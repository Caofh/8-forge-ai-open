/**
 * 低代码协议 / 页面的通用工具：数据路径解析、属性默认值、绑定求值。
 *
 * 放在 shared 下是因为主进程（AI 生成模块后的规范化、数据源取值）与
 * 渲染层（画布、属性面板）必须用**同一套**规则，否则「预览看到 A、导出看到 B」。
 */

import type {
  LowCodeBlockEvent,
  LowCodeBlockInstance,
  LowCodeBlockStyle,
  LowCodeDataMode,
  LowCodeEventTrigger,
  LowCodeExternalScript,
  LowCodeExternalStyle,
  LowCodePage,
  LowCodePageStyle,
  LowCodePropValue,
  LowCodeProtocol,
} from './types'
import { blockVars, isModuleVarBinding, splitModuleVarPath } from './vars'

/**
 * 按路径取值，支持 `a.b` / `a[0].b` 两种写法。
 *
 * 遇到 undefined / null 直接返回 undefined（而不是抛错）：绑定的字段经常是
 * 接口还没回来、或者用户刚把上一层的字段改名，此时应该显示占位符而不是炸掉画布。
 */
export function getByPath(source: unknown, path?: string): unknown {
  if (!path) return source
  if (source == null) return undefined
  const segments = String(path)
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((item) => item.trim())
    .filter(Boolean)
  let current: unknown = source
  for (const segment of segments) {
    if (current == null) return undefined
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isFinite(index)) return undefined
      current = current[index]
      continue
    }
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * 按路径写值，支持 `a.b` / `a[0].b`。
 *
 * 与 `getByPath` 对称：初始化动作要把数据源结果塞到基座数据的某个 key 上，
 * 而 key 允许写成 `user.profile` 这种嵌套形式。中间层不存在时自动补对象/数组，
 * 让「随便写一个路径」也能生效，而不是静默失败。
 */
export function setByPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = String(path || '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((item) => item.trim())
    .filter(Boolean)
  if (!segments.length) return
  let current: Record<string, unknown> | unknown[] = target
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]
    const nextIsIndex = /^\d+$/.test(segments[i + 1])
    const holder = current as Record<string, unknown>
    const existing = holder[segment]
    if (existing == null || typeof existing !== 'object') {
      holder[segment] = nextIsIndex ? [] : {}
    }
    current = holder[segment] as Record<string, unknown> | unknown[]
  }
  const last = segments[segments.length - 1]
  if (Array.isArray(current) && /^\d+$/.test(last)) {
    current[Number(last)] = value
    return
  }
  ;(current as Record<string, unknown>)[last] = value
}

/** 生成一份「按协议默认值填满」的属性表 —— 新建实例时用。 */
export function createDefaultProps(protocol: LowCodeProtocol): Record<string, LowCodePropValue> {
  const props: Record<string, LowCodePropValue> = {}
  for (const group of protocol.propsSchema.groups) {
    for (const [key, field] of Object.entries(group.fields)) {
      const initial = field.default !== undefined ? field.default : guessDefault(field.type)
      props[key] = { kind: 'literal', value: cloneValue(initial) }
    }
  }
  return props
}

function guessDefault(type: string): unknown {
  switch (type) {
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'list':
    case 'table':
      return []
    case 'color':
      return '#b8956a'
    case 'json':
      return {}
    default:
      return ''
  }
}

function cloneValue<T>(value: T): T {
  if (value == null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}

export const DEFAULT_BLOCK_STYLE: LowCodeBlockStyle = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}

export const DEFAULT_PAGE_STYLE: LowCodePageStyle = {
  background: '#faf9f6',
  maxWidth: 960,
  padding: 32,
  gap: 16,
}

/**
 * 模块级下拉里代表「页面基座」的取值。
 *
 * 绑定对象里 `sourceId: ''` 表示直接读基座，而 `<select>` 的 `value=""` 又要留给
 * 「不绑定」，两个语义撞在一起就没法用一个值表达。这里用一个不可能与数据源 id
 * 冲突的哨兵值占住基座那一项，只在 UI 层来回翻译，落盘时仍是 `sourceId: ''`。
 */
export const BASE_SOURCE_VALUE = '__base__'

/**
 * 一条绑定**实际生效**的数据源 id。
 *
 * 语义分三档，缺一档都会把用户的选择吃掉：
 *  - 不是绑定（字面量 / 没配）→ 返回 `''`，调用方据此判断「没绑东西」；
 *  - 绑定且 `sourceId === ''` → **玩家显式选了页面基座**，必须原样返回 `''`；
 *  - 绑定但没写 `sourceId` → 早期数据 / 删数据源后留下的形态，回落到模块级
 *    `dataSourceId`，再没有就是基座。
 *
 * 之前这里写成 `entry.sourceId || block.dataSourceId`，把第二档的 `''` 当成了
 * 「没写」，于是用户在上面的下拉里选了「页面基座」，画布读到的却还是模块级那个接口。
 */
export function bindingSourceId(
  entry: LowCodePropValue | undefined,
  fallbackSourceId?: string,
): string {
  if (!entry || entry.kind !== 'binding') return ''
  /**
   * 「读本模块变量」不是数据源，必须返回 `''`：它有自己的一套求值分支
   * （`moduleVarBindingValue`），若把哨兵值当成 sourceId 传下去，
   * 每个调用点都会去数据源表里找一个不存在的 id。
   */
  if (isModuleVarBinding(entry)) return ''
  if (entry.sourceId === '') return ''
  return entry.sourceId ?? fallbackSourceId ?? ''
}

/**
 * 「读本模块变量」这条绑定的取值。
 *
 * 路径第一段是**变量名**，其余部分是变量内部的子路径（`articles.0.title`）。
 * 变量表由调用方给：编辑器的表和产物的表来源不同（前者算在 composable、
 * 后者算在运行时），但「先按名字查、再按子路径深入」这一层必须完全一致，
 * 否则会出现「编辑器里能显示、导出后空白」。
 *
 * 变量不存在时返回 `undefined`（而不是抛错）：变量可能是 `ctx.var()` 在
 * 初始化代码里写的，那一轮还没跑完时查不到是正常状态。
 */
export function moduleVarBindingValue(
  entry: LowCodePropValue | undefined,
  vars: Record<string, unknown> | undefined | null,
): unknown {
  if (!entry || entry.kind !== 'binding') return undefined
  if (!isModuleVarBinding(entry)) return undefined
  const { name, rest } = splitModuleVarPath(entry.path)
  if (!name) return undefined
  if (!vars || !(name in vars)) return undefined
  return getByPath(vars[name], rest)
}

/** 字段在当前实例上的「可用取值」：字面量直接给，绑定交给调用方解析。 */
export function literalValue(
  props: Record<string, LowCodePropValue>,
  key: string,
): unknown {
  const entry = props[key]
  if (!entry) return undefined
  return entry.kind === 'literal' ? entry.value : undefined
}

/** 读字符串属性，带兜底（渲染模板里大量用到） */
export function propString(
  props: Record<string, LowCodePropValue>,
  key: string,
  fallback = '',
): string {
  const value = literalValue(props, key)
  if (value == null) return fallback
  return String(value)
}

/** 读数字属性 */
export function propNumber(
  props: Record<string, LowCodePropValue>,
  key: string,
  fallback = 0,
): number {
  const value = literalValue(props, key)
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** 读布尔属性 */
export function propBoolean(
  props: Record<string, LowCodePropValue>,
  key: string,
  fallback = false,
): boolean {
  const value = literalValue(props, key)
  if (typeof value === 'boolean') return value
  if (value == null) return fallback
  return value === 'true' || value === 1
}

/** 读数组属性（列表 / 表格 / 图表） */
export function propArray(
  props: Record<string, LowCodePropValue>,
  key: string,
): unknown[] {
  const value = literalValue(props, key)
  return Array.isArray(value) ? value : []
}

/**
 * 把任意数据「掰」成可用的数组。
 *
 * 接口返回的形状五花八门：`[...]`、`{ list: [...] }`、`{ data: { rows: [...] } }`。
 * 绑定的字段如果是数组型属性，这里尽力找一层数组出来，找不到就退回空数组 ——
 * 让用户看到「没数据」而不是一个报错，然后在数据源面板里改 path。
 */
export function coerceArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value == null) return []
  if (typeof value === 'object') {
    const preferred = ['list', 'rows', 'items', 'data', 'records', 'results']
    const record = value as Record<string, unknown>
    for (const key of preferred) {
      if (Array.isArray(record[key])) return record[key] as unknown[]
    }
    for (const item of Object.values(record)) {
      if (Array.isArray(item)) return item
    }
  }
  return []
}

/**
 * 数据「空」的判定：null / 空数组 / 空对象。
 *
 * `{}` 与 `[]` 在业务失败时极常见（`{"data":{},"code":500}`），
 * 单看 `data != null` 会把它当成「有数据」。
 */
export function isEmptyData(value: unknown): boolean {
  if (value == null) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as object).length === 0
  return false
}

/**
 * 识别「HTTP 200 但业务失败」的响应体。
 *
 * 内部接口普遍用 200 承载错误：
 *   { code: 500, status: 'fail', msg: 'header中请传入token', data: {} }
 * 只看 `res.ok` 会把它当成功，于是画布上只剩一句「暂无数据」——
 * 用户无法区分「没权限 / 参数错」和「真的没数据」，这正是最难排查的一类。
 *
 * 判定刻意保守（宁可漏报，不能把正常的列表判成失败）：
 *  - `status: fail/error`、`success: false` 是强信号，直接算失败；
 *  - `code >= 400` 只有**同时 data 为空**才算 —— 有些接口成功时也返回
 *    1000 这类自定义码并且带数据，那种不能被误判。
 */
export function detectBusinessError(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>

  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : ''
  const failedStatus = status === 'fail' || status === 'failed' || status === 'error'
  const failedSuccess = record.success === false || record.success === 'false'
  const code = record.code ?? record.errcode ?? record.errCode
  const numericCode = typeof code === 'number' ? code : Number(code)
  const failedCode = Number.isFinite(numericCode) && numericCode >= 400 && isEmptyData(record.data)

  if (!failedStatus && !failedSuccess && !failedCode) return undefined

  for (const key of ['msg', 'message', 'error', 'errmsg', 'errMsg', 'err']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return `业务状态失败（${status || `code=${String(code)}`}）`
}

/**
 * 原始响应最多保留多少字符（面板上要拿它做 JSON 折叠展示）。
 *
 * 上一版写死 20_000，实际不够用：一个普通的「文章列表」接口回 30 条记录
 * 就已经越过 20k，而**被截断的 JSON 解析不出来** —— 面板上会退化成纯文本，
 * 没有折叠、没有高亮，用户很容易误判成「接口返回的格式不对」，
 * 真正的原因只是响应太大。
 *
 * 200_000 覆盖绝大多数业务接口的整页响应；仍然设上限是因为这份字符串
 * 要走 IPC 进渲染层、再交给 Monaco 建模，不设限的话几个大接口同时试跑
 * 就能把渲染进程的内存推上去。
 */
export const RAW_RESPONSE_LIMIT = 200_000

/**
 * 按上限截断响应体，并把「是否截断」一起返回。
 *
 * 截断标记不能省：它决定了面板如何解释这份内容。没有标记时，
 * 「JSON 解析失败」只能报成「响应不是 JSON」，而用户看到的是一个
 * 明明以 `{` 开头的响应 —— 于是会去怀疑接口。有了标记就能直说
 * 「响应太大，只展示了前 N 字符」。
 */
export function clipRawResponse(raw: string): { raw: string; rawTruncated?: boolean } {
  const text = String(raw ?? '')
  if (text.length <= RAW_RESPONSE_LIMIT) return { raw: text }
  return { raw: text.slice(0, RAW_RESPONSE_LIMIT), rawTruncated: true }
}

/**
 * 响应顶层的字段名（只对「解析后的对象」有意义）。
 *
 * 为什么不用 `data`：那已经是**按路径切完**的结果，路径写对时它只剩
 * `products` 里面的东西，恰好把「能填 products」这条线索弄丢了。
 * 要提示用户该往路径里填什么，只能回到切之前的完整响应上找。
 *
 * 从解析后的对象取值而不是在面板里 `JSON.parse(raw)`：响应被截断时
 * `raw` 不是合法 JSON，面板自己解析必然失败 —— 而这里手里是完整数据。
 */
export function topLevelKeysOf(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  return Object.keys(parsed as object)
}

/**
 * 修正「一个 URL 里出现两个 `?`」的手误。
 *
 * 拼接参数时的典型笔误：`...?r=1795?test=1`。按 URL 规则第二个 `?` 属于
 * 第一个参数的值，于是服务端只收到 `r=1795?test=1`、`test` 参数直接消失，
 * 表现为「接口莫名其妙要 token / 缺参数」。这里把参数区里多余的 `?` 换成 `&`。
 */
export function normalizeQueryUrl(url: string): { url: string; fixed: boolean } {
  const raw = String(url ?? '')
  const head = raw.indexOf('?')
  if (head < 0) return { url: raw, fixed: false }
  const query = raw.slice(head + 1)
  if (!query.includes('?')) return { url: raw, fixed: false }
  return { url: `${raw.slice(0, head + 1)}${query.replace(/\?/g, '&')}`, fixed: true }
}

/**
 * 「取值路径没命中」的诊断文案 —— 给一条能照着改的提示。
 *
 * 为什么独立成一个函数：接口数据源（主进程）与基座数据源（渲染层内存）都会
 * 按 `path` 取值，取值失败时的表现一模一样（undefined → 画布上一片空白 /
 * 显示占位符），但原因可能是完全不同的一层写错了。把提示语收敛到一处，
 * 才能保证两条链路给出同一句话、指向同一个改法。
 *
 * 只在**确实没取到**时返回，空数组 / 0 / false 都算合法结果不提示。
 *
 * `scope` 决定句式：`response` 说的是「响应顶层字段」（外部接口），
 * `base` 说的是「基座现有字段」（页面基座），用户一眼能看出该改哪一层。
 */
export function pathMissNotice(
  data: unknown,
  path: string | undefined,
  root: unknown,
  scope: 'response' | 'base' = 'response',
): string | undefined {
  if (!path) return undefined
  if (data !== undefined && data !== null) return undefined
  const keys = root && typeof root === 'object' && !Array.isArray(root)
    ? Object.keys(root as object)
    : []
  const label = scope === 'base' ? '基座现有字段' : '响应顶层字段'
  return keys.length
    ? `取值路径「${path}」没有命中，${label}：${keys.join('、')}`
    : `取值路径「${path}」没有命中`
}

/**
 * 把字段名压成可比较的形式：`type_name` / `typeName` / `type-name` → `typename`。
 * 用于「候选词模糊命中」，见 `rowField`。
 */
function normalizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
}

/**
 * 读一行的某个字段，允许「主标题 / 次要字段」多级兜底。
 *
 * 两轮匹配：
 *  1. **精确命中**候选词，行为与之前完全一致；
 *  2. 精确都没中时，做一次包含匹配：候选词作为子串出现在键名里（`type_name`
 *     命中 `name`、`sub_title` 命中 `title`）。
 *
 * 第二轮是为内部接口加的 —— 它们常用 `type_name` / `app_title` 这类带前缀的命名，
 * 只认 `title` / `name` 时列表会渲染成一排 `-`，用户只会以为「没绑上数据」。
 * 放在精确匹配之后，保证带前缀的键不会抢掉真正的 `title` 键。
 */
export function rowField(row: unknown, keys: string[], fallback = ''): string {
  if (row == null) return fallback
  if (typeof row !== 'object') return String(row)
  const record = row as Record<string, unknown>

  const usable = (value: unknown) => value != null && value !== ''

  for (const key of keys) {
    const value = record[key]
    if (usable(value)) return String(value)
  }

  const entries = Object.entries(record).filter(([, value]) => usable(value))
  for (const key of keys) {
    const needle = normalizeKey(key)
    if (!needle) continue
    const hit = entries.find(([entryKey]) => normalizeKey(entryKey).includes(needle))
    if (hit) return String(hit[1])
  }
  return fallback
}

/**
 * 带「显式字段映射」的行内取值。
 *
 * 优先级：用户配的映射 → 原来的 `rowField` 自动兜底。
 *
 * 为什么要留兜底而不是「配了就只认配置」：用户先建好模块（还没选数据源）、
 * 之后才绑接口，这中间画布不能变成一排 `-`；反过来，一旦映射命中就直接用，
 * 保证 `type_name` 这种字段被稳定地取到，不会被别的近似键抢走。
 */
export function mappedField(
  row: unknown,
  role: string,
  fieldMap: Record<string, string> | undefined,
  keys: string[],
  fallback = '',
): string {
  if (row == null) return fallback
  if (typeof row !== 'object') return String(row)
  const record = row as Record<string, unknown>
  const mapped = fieldMap?.[role]
  if (mapped) {
    const value = record[mapped]
    if (value != null && value !== '') return String(value)
  }
  return rowField(row, keys, fallback)
}

/**
 * 把字段映射「翻译」到数据上，给自定义（HTML）模块用。
 *
 * 内置模块是逐行调用 `mappedField` 取值；而 AI 生成的 HTML 模块是在模板里写
 * `{{#each props.items}}` + `{{this.title}}`，宿主插不进去。这里换个做法：
 * 渲染前把每一行「复制一份并补上角色名」（`{ type_name: 'x' }` → `{ type_name: 'x', title: 'x' }`），
 * 模板里的 `{{this.title}}` 于是自然取到值，模板本身完全不用改。
 *
 * 只处理数组（逐行渲染的前提），对象/标量原样返回 —— 不做深拷贝，
 * 避免为一次渲染复制整份数据。
 */
export function applyFieldAliases(
  values: Record<string, unknown>,
  fieldMap: Record<string, string> | undefined,
): Record<string, unknown> {
  const entries = Object.entries(fieldMap ?? {}).filter(([, field]) => Boolean(field))
  if (!entries.length) return values
  const output: Record<string, unknown> = { ...values }
  for (const [key, value] of Object.entries(values)) {
    if (!Array.isArray(value)) continue
    output[key] = value.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row
      const record = row as Record<string, unknown>
      const patched: Record<string, unknown> = { ...record }
      for (const [role, field] of entries) {
        if (record[field] !== undefined) patched[role] = record[field]
      }
      return patched
    })
  }
  return output
}

/**
 * 从一行数据里推出「可选的字段名列表」，供属性面板做映射下拉。
 *
 * 只取第一行：同一接口的行结构一致，列全部字段没意义；
 * 而且这里是属性面板每次渲染都会调用，遍历整份数据会明显拖慢大列表。
 */
export function rowKeysOf(rows: unknown): string[] {
  if (!Array.isArray(rows) || !rows.length) return []
  const first = rows[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return []
  return Object.keys(first as Record<string, unknown>)
}

/**
 * 各角色在「没配映射」时用到的兜底字段名，只用于属性面板里的提示文案
 * （`自动（title / label / name）`），让用户知道不配映射也能先看到东西。
 */
const ROW_FIELD_HINTS: Record<string, string[]> = {
  title: ['title', 'label', 'name'],
  desc: ['desc', 'description', 'summary'],
  tag: ['tag', 'badge', 'status'],
  time: ['time', 'date', 'timestamp'],
  label: ['title', 'name', 'key'],
  value: ['value', 'count', 'amount'],
}

export function rowFieldHint(role: string): string {
  const keys = ROW_FIELD_HINTS[role]
  return keys ? keys.join(' / ') : '自动推断'
}

/**
 * 给某一组字段名「猜」一套映射。
 *
 * 用途是属性面板里那个「自动匹配」按钮：用户看到接口字段是
 * `type_name / create_time / sort`，不想逐个手选，就让这里按角色候选词打一次分。
 *
 * 打分规则（分数高者胜，已分配过的字段名不再复用）：
 *  - 完全相同 100 分（`title` 对 `title`）；
 *  - 字段名包含候选词 80 分（`type_name` 命中 `name`）；
 *  - 候选词包含字段名 60 分（`name` 对 `appName` 归一化后互相包含）。
 * 低于 60 分就不猜 —— 猜错的映射比留空更糟，留空至少会走自动推断。
 */
export function suggestFieldMap(
  roles: string[],
  keys: string[],
): Record<string, string> {
  const used = new Set<string>()
  const result: Record<string, string> = {}
  for (const role of roles) {
    const hints = ROW_FIELD_HINTS[role]
    if (!hints?.length) continue
    let bestKey = ''
    let bestScore = 0
    for (const key of keys) {
      if (used.has(key)) continue
      const normalizedKey = normalizeKey(key)
      // 单字符键（`a`、`x`）在「反向包含」里几乎必然误命中，直接跳过
      if (normalizedKey.length < 2) continue
      let score = 0
      for (const hint of hints) {
        const needle = normalizeKey(hint)
        if (!needle) continue
        if (normalizedKey === needle) score = Math.max(score, 100)
        else if (normalizedKey.includes(needle)) score = Math.max(score, 80)
        // 反向包含只在候选词不短于 3 个字符时成立，否则 `label` 会被 `a` 命中
        else if (needle.length >= 3 && needle.includes(normalizedKey)) score = Math.max(score, 60)
      }
      if (score > bestScore) {
        bestScore = score
        bestKey = key
      }
    }
    if (bestKey && bestScore >= 60) {
      result[role] = bestKey
      used.add(bestKey)
    }
  }
  return result
}

/** 常见字段的中文列名，给「自动生成表格列」用；不在表里的直接显示字段名 */
const COLUMN_LABELS: Record<string, string> = {
  id: 'ID',
  uid: '用户',
  name: '名称',
  title: '标题',
  type_name: '类型',
  status: '状态',
  sort: '排序',
  desc: '描述',
  description: '描述',
  value: '数值',
  count: '数量',
  create_time: '创建时间',
  update_time: '更新时间',
}

/**
 * 按数据行的真实字段生成表格列。
 *
 * 用在两种地方：用户没配列定义（`columns` 为空），或者配的列和数据完全对不上
 * （换了一个接口）。这两种情况下继续按旧列渲染就是一整张 `-`，
 * 自动按字段出一套列至少让页面立刻可读，用户再按需改名即可。
 */
export function columnsFromRows(rows: unknown): Array<{ key: string; label: string }> {
  return rowKeysOf(rows).map((key) => ({ key, label: COLUMN_LABELS[key] ?? key }))
}

/* ----------------------------------------------------------- 数据模式 / 事件 */

/**
 * 模块的数据模式。老页面（没写这个字段）一律按 `static` 处理 ——
 * 之前的行为就是「配置阶段算好、产物是静态快照」，保持向后兼容。
 */
export function blockDataMode(block: LowCodeBlockInstance | undefined | null): LowCodeDataMode {
  return block?.dataMode === 'dynamic' ? 'dynamic' : 'static'
}

/** 页面里是否存在动态模块 —— 预览/导出据此决定要不要带运行时脚本 */
export function hasDynamicBlocks(page: LowCodePage | null | undefined): boolean {
  return (page?.blocks ?? []).some((block) => blockDataMode(block) === 'dynamic')
}

/** 页面里是否存在启用中的事件 */
export function hasEvents(page: LowCodePage | null | undefined): boolean {
  return (page?.blocks ?? []).some((block) =>
    (block.events ?? []).some((event) => event.enabled !== false && (event.code ?? '').trim()),
  )
}

/** 页面初始化代码（老页面没有这个字段，统一回空串） */
export function pageInitCode(page: LowCodePage | null | undefined): string {
  return typeof page?.initCode === 'string' ? page.initCode : ''
}

/** 页面是否配了「会真正执行」的初始化代码（只有空白 = 没配） */
export function hasInitCode(page: LowCodePage | null | undefined): boolean {
  return pageInitCode(page).trim().length > 0
}

/**
 * 页面级 script 外链（老页面没有这个字段，统一回空数组）。
 *
 * 只做「读」不做「清洗」：地址是否合法、是否重复，交给面板即时提示；
 * 这里如果顺手过滤掉空地址，用户在面板里刚敲下第一行时那条配置就会「消失」，
 * 输入框跟着被重建，光标也就跑了。
 */
export function pageExternalScripts(
  page: LowCodePage | null | undefined,
): LowCodeExternalScript[] {
  return Array.isArray(page?.externalScripts) ? page.externalScripts : []
}

/**
 * 真正会被加载的外链：过滤掉停用的与地址为空的。
 *
 * 产品里三处都要用同一份判定 —— 编辑器画布注入、产物 `<head>`、以及
 * 「有没有外链」的判断，否则会出现「面板上写着已启用、画布与产物里却没有」。
 */
export function activeExternalScripts(
  page: LowCodePage | null | undefined,
): Array<LowCodeExternalScript & { src: string }> {
  return pageExternalScripts(page).filter(
    (item): item is LowCodeExternalScript & { src: string } =>
      Boolean(item) && item.enabled !== false && typeof item.src === 'string' && item.src.trim().length > 0,
  )
}

/** 页面是否配了会加载的外链 —— 产物据此决定要不要在 `<head>` 里输出 */
export function hasExternalScripts(page: LowCodePage | null | undefined): boolean {
  return activeExternalScripts(page).length > 0
}

/**
 * 页面级 CSS 外链（老页面没有这个字段，统一回空数组）。
 *
 * 与 `pageExternalScripts` 完全同构：只读不清洗。空地址的那条要留在列表里，
 * 否则用户刚点「+ 外链」敲第一个字符时，那一行就被过滤掉、输入框重建、光标跑掉。
 */
export function pageExternalStyles(
  page: LowCodePage | null | undefined,
): LowCodeExternalStyle[] {
  return Array.isArray(page?.externalStyles) ? page.externalStyles : []
}

/**
 * 真正会被插入的样式表：过滤掉停用的与地址为空的。
 *
 * 与 `activeExternalScripts` 共用同一套判定标准（启用 + 地址非空），
 * 三处都用它 —— 编辑器画布注入、产物 `<head>`、以及「有没有外链」的判断。
 */
export function activeExternalStyles(
  page: LowCodePage | null | undefined,
): Array<LowCodeExternalStyle & { href: string }> {
  return pageExternalStyles(page).filter(
    (item): item is LowCodeExternalStyle & { href: string } =>
      Boolean(item) && item.enabled !== false && typeof item.href === 'string' && item.href.trim().length > 0,
  )
}

/** 页面是否配了会插入的样式表 —— 产物 / 弹窗据此决定要不要提「需要联网」 */
export function hasExternalStyles(page: LowCodePage | null | undefined): boolean {
  return activeExternalStyles(page).length > 0
}

/** 模块初始化代码（老页面 / 老模块没有这个字段，统一回空串） */
export function blockInitCode(block: LowCodeBlockInstance | null | undefined): string {
  return typeof block?.initCode === 'string' ? block.initCode : ''
}

/** 模块是否配了「会真正执行」的初始化代码（只有空白 = 没配） */
export function hasBlockInitCode(block: LowCodeBlockInstance | null | undefined): boolean {
  return blockInitCode(block).trim().length > 0
}

/** 页面里是否有任何模块配了初始化代码 —— 预览/导出据此决定要不要带运行时脚本 */
export function hasAnyBlockInitCode(page: LowCodePage | null | undefined): boolean {
  return (page?.blocks ?? []).some((block) => hasBlockInitCode(block))
}

/**
 * 页面里有没有「指向接口的全局变量」。
 *
 * 这类变量必须联网才有值，因此即使全部模块都是静态模式，产物也得带运行时
 * 请求一次；否则用户在事件里读到的是 undefined，而界面上完全看不出异常
 * （画布上的数据是配置阶段算好的，本来就是对的）。
 */
export function hasHttpVars(page: LowCodePage | null | undefined): boolean {
  const httpIds = new Set(
    (page?.dataSources ?? []).filter((source) => source.kind === 'http').map((source) => source.id),
  )
  if (!httpIds.size) return false
  return (page?.blocks ?? []).some((block) =>
    blockVars(block).some((item) => httpIds.has(item.sourceId)),
  )
}

/**
 * 页面里有没有「初始化动作引用了接口」。
 *
 * 这类动作就是把**接口数据**注入基座：`初始化动作 + 接口 → baseData.key`，
 * 之后所有模块（包括静态模块）都从这个 key 取值。
 *
 * 为什么必须单独判：之前产物运行时的联网条件是「有动态模块 或 有接口全局变量」，
 * 于是「全部模块都是静态 + 用接口给基座注入主数据」的页面在产物里**完全不发请求**，
 * 注入那一步被跳过，绑定到那个 key 的模块全是空的；而编辑器画布上一切正常
 * （编辑器不看动态模块，照样请求、照样注入）—— 典型的「编辑器里对、产物里错」。
 *
 * 用户选「静态」的意思是「模块不要自己实时请求」，不是「整页不要联网」：
 * 页面主数据来自接口时，产物必须请求一次才能拿到它。
 */
export function httpInitSourceIds(page: LowCodePage | null | undefined): Set<string> {
  const httpIds = new Set(
    (page?.dataSources ?? []).filter((source) => source.kind === 'http').map((source) => source.id),
  )
  const used = new Set<string>()
  if (!httpIds.size) return used
  for (const action of page?.initActions ?? []) {
    if (action.sourceId && httpIds.has(action.sourceId)) used.add(action.sourceId)
  }
  return used
}

/** 页面初始化动作里是否引用了接口（见 `httpInitSourceIds` 的说明） */
export function hasHttpInitActions(page: LowCodePage | null | undefined): boolean {
  return httpInitSourceIds(page).size > 0
}

/**
 * 一个模块用到的数据源 id（含隐式读基座时返回的 `''`，调用方自己过滤）。
 *
 * 三个来源都要算，缺一个就会出现「明明用了却没请求」：
 *  1. 属性绑定上的 `sourceId`（`bindingSourceId` 处理了「显式选基座」与「没写」的差别）；
 *  2. 全局变量上的 `sourceId` —— 变量本身不渲染内容，但只要事件里读它，
 *     就必须有数据，所以它也是一条真实的使用关系；
 *  3. 模块级历史字段 `dataSourceId`（老页面 / 删数据源后残留的形态）。
 */
export function blockSourceIds(block: LowCodeBlockInstance | null | undefined): string[] {
  if (!block) return []
  const ids = new Set<string>()
  for (const entry of Object.values(block.props ?? {})) {
    if (!entry || entry.kind !== 'binding') continue
    const id = bindingSourceId(entry, block.dataSourceId)
    if (id) ids.add(id)
  }
  for (const item of blockVars(block)) {
    if (item.sourceId) ids.add(item.sourceId)
  }
  if (block.dataSourceId) ids.add(block.dataSourceId)
  return [...ids]
}

/**
 * 整份页面**真正用得到**的数据源 id 集合。
 *
 * 这个问题在整个链路上只该有一个答案，所以放在 shared：
 * 编辑器（`useLowCodePage.resolveAll`）、产物运行时（`buildRuntimePayload`）、
 * 面板（「未被使用」标注）三处必须一致。之前编辑器是按 `page.dataSources`
 * 全量请求的 —— 页面里留了几条不再使用的接口草稿，预览产物里就会把它们全部
 * 请求一遍，用户看到的是「我明明只用了接口3，为什么三个接口都发了」。
 *
 * 计入的两类：
 *  - 模块绑定 / 模块全局变量 / 模块历史字段（`blockSourceIds`）；
 *  - 初始化动作引用的数据源 —— 它把数据注入基座，是页面主数据的入口，
 *    即便没有任何模块直接绑定它，也一定要请求。
 *
 * 已隐藏（`visible: false`）的模块照样计入：它可能被重新显示出来，
 * 而且事件/变量在产物里依然有效。
 */
export function usedSourceIds(page: LowCodePage | null | undefined): Set<string> {
  const known = new Set((page?.dataSources ?? []).map((source) => source.id))
  const used = new Set<string>()
  const add = (id: string | undefined | null) => {
    if (id && known.has(id)) used.add(id)
  }

  for (const block of page?.blocks ?? []) {
    for (const id of blockSourceIds(block)) add(id)
  }
  for (const action of page?.initActions ?? []) add(action.sourceId)

  return used
}

/** 页面上没被任何模块 / 初始化动作引用的数据源 id（面板用来标注「未被使用」） */
export function unusedSourceIds(page: LowCodePage | null | undefined): Set<string> {
  const used = usedSourceIds(page)
  return new Set(
    (page?.dataSources ?? []).map((source) => source.id).filter((id) => !used.has(id)),
  )
}

/**
 * 代码里 `ctx.fetch('xxx', ...)` 直接点名的数据源 id。
 *
 * 为什么要单独扫一遍代码：
 *  产物下发的 `dataSources` 按「页面真正用得到的那几条」裁剪（见 `usedSourceIds`），
 *  而这份清单只统计**声明式**的用法（模块绑定 / 全局变量 / 初始化动作）。
 *  「只在代码里 fetch 一次」的接口在清单里根本不存在，于是被裁掉 ——
 *  产物里 `ctx.fetch` 直接报「数据源不存在」，编辑器里却一切正常
 *  （编辑器用的是完整的 `page.dataSources`）。这是最难解释的一类偏差。
 *
 * 扫出来的 id **只用于「把接口留在产物里」**，不参与 `usedSourceIds`：
 * 后者决定的是「页面一打开就主动请求哪些」，而事件里的 fetch 是点下去才发，
 * 提前请求一遍纯属浪费，还会让「没点按钮就多打了几个请求」重现。
 *
 * 只认字面量（单 / 双引号 / 无反引号插值的模板串）：`ctx.fetch(name)` 这种
 * 变量传参没法静态求值，留给运行时按完整的 dataSources 兜底。
 */
const FETCH_LITERAL_RE = /ctx\s*\.\s*fetch\s*\(\s*(['"`])([^'"`$]+)\1/g

export function codeFetchSourceIds(page: LowCodePage | null | undefined): Set<string> {
  const ids = new Set<string>()
  if (!page) return ids
  const codes: string[] = []
  const pageCode = pageInitCode(page)
  if (pageCode.trim()) codes.push(pageCode)
  for (const block of page.blocks ?? []) {
    const initCode = blockInitCode(block)
    if (initCode.trim()) codes.push(initCode)
    for (const event of block.events ?? []) {
      if (event.enabled === false) continue
      if ((event.code ?? '').trim()) codes.push(event.code)
    }
  }
  for (const code of codes) {
    FETCH_LITERAL_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = FETCH_LITERAL_RE.exec(code))) {
      const id = (match[2] ?? '').trim()
      if (id) ids.add(id)
    }
  }
  return ids
}

/** 新建一条事件的骨架（id 唯一、默认启用） */
export function createBlockEvent(
  target: string,
  trigger: LowCodeEventTrigger = 'click',
  code = '',
): LowCodeBlockEvent {
  return {
    id: `evt-${Math.random().toString(36).slice(2, 9)}`,
    target,
    trigger,
    code,
    enabled: true,
  }
}

/**
 * 事件目标的展示名：目录里能查到就用中文名，查不到（手写选择器）就原样显示
 */
export function eventTargetLabel(
  target: string,
  catalogue: Array<{ key: string; title: string }>,
): string {
  const hit = catalogue.find((item) => item.key === target)
  return hit ? hit.title : target
}

/**
 * 新建事件时的默认目标：取目录里第一个「非按行」的元素。
 *
 * 优先非按行是因为「点整块标题」比「点某一行的文字」更常见；
 * 目录为空（HTML 模板模块且没声明 elements）时返回空串，由面板提示手写选择器。
 */
export function defaultEventTargetKey(
  catalogue: Array<{ key: string; title: string; perRow?: boolean }>,
): string {
  const flat = catalogue.find((item) => !item.perRow)
  return (flat ?? catalogue[0])?.key ?? ''
}

/** 新建一个页面骨架 */
export function createEmptyPage(name: string): LowCodePage {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name,
    description: '',
    version: 1,
    baseData: {},
    initActions: [],
    initCode: '',
    /** 新建页面的外链先给空数组（与 initCode 同理：字段先摆好，JSON 里能看到） */
    externalScripts: [],
    externalStyles: [],
    dataSources: [],
    blocks: [],
    style: { ...DEFAULT_PAGE_STYLE },
    createdAt: now,
    updatedAt: now,
  }
}

/** 以某个协议新建一个模块实例 */
export function createBlockInstance(protocol: LowCodeProtocol, title?: string): LowCodeBlockInstance {
  return {
    id: crypto.randomUUID(),
    protocolId: protocol.id,
    title: title?.trim() || protocol.name,
    props: createDefaultProps(protocol),
    style: { ...DEFAULT_BLOCK_STYLE },
    visible: true,
    /** 新建模块的初始化代码是空的（与页面级 initCode 一致，先写空串而不是缺字段） */
    initCode: '',
  }
}

/** 模块在画布上的列宽（百分比） */
export function widthPercent(width: LowCodeBlockStyle['width']): string {
  if (width === 'half') return 'calc(50% - var(--lc-gap, 16px) / 2)'
  if (width === 'third') return 'calc(33.333% - var(--lc-gap, 16px) * 2 / 3)'
  return '100%'
}

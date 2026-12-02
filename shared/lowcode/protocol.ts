import type {
  LowCodeCategory,
  LowCodeElementSpec,
  LowCodeFieldSchema,
  LowCodePropGroup,
  LowCodeProtocol,
} from './types'

/**
 * 模块协议（`LowCodeProtocol`）的**规范化**与**源码解析**。
 *
 * 放在 shared 而不是主进程，是因为现在有三个入口要写同一份协议：
 *  1. AI 生成（主进程 `electron/lowcode/ai.ts`，模型输出不可信）；
 *  2. 手动粘贴 JSON 源码（渲染层「AI 生成新模块 → 手动增加」）；
 *  3. 二次编辑自定义模块的源码（渲染层属性面板 → 编辑模块源代码）。
 *
 * 三者必须走**同一套**兜底：否则同一个 JSON 从 AI 出来能拖、手动粘贴就报错，
 * 用户完全无法理解差异从哪来。
 *
 * 规范化策略：宁可降级成「一个能改文字的模块」，也不让一个坏协议进模块库 ——
 * 进库之后用户拖到画布上会一直报错，而错误源头（那份 JSON）早就被忘掉了。
 */

/** 合法的模块分类（与 `LowCodeCategory` 一一对应，顺序即左侧模块库的分组顺序）。 */
export const PROTOCOL_CATEGORIES: LowCodeCategory[] = [
  'layout',
  'text',
  'data',
  'chart',
  'media',
  'action',
  'custom',
]

/** 属性面板支持的控件类型（与 `LowCodeFieldType` 一一对应）。 */
const FIELD_TYPES = new Set([
  'string',
  'textarea',
  'number',
  'boolean',
  'color',
  'select',
  'list',
  'table',
  'json',
])

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

function normalizeField(raw: unknown): LowCodeFieldSchema | null {
  const record = asRecord(raw)
  const type = asString(record.type, 'string')
  const safeType = (FIELD_TYPES.has(type) ? type : 'string') as LowCodeFieldSchema['type']
  const field: LowCodeFieldSchema = { type: safeType }
  const title = asString(record.title)
  if (title) field.title = title
  const description = asString(record.description)
  if (description) field.description = description
  if (record.default !== undefined) field.default = record.default
  if (Array.isArray(record.options)) {
    field.options = record.options.map((item) => asString(item)).filter(Boolean)
  }
  for (const key of ['min', 'max', 'step'] as const) {
    const value = Number(record[key])
    if (Number.isFinite(value)) field[key] = value
  }
  const placeholder = asString(record.placeholder)
  if (placeholder) field.placeholder = placeholder
  if (record.bindable === true) field.bindable = true

  const itemFields = asRecord(record.itemFields)
  if (Object.keys(itemFields).length) {
    const normalized: Record<string, LowCodeFieldSchema> = {}
    for (const [key, value] of Object.entries(itemFields)) {
      const field2 = normalizeField(value)
      if (field2) normalized[key] = field2
    }
    if (Object.keys(normalized).length) field.itemFields = normalized
  }
  if (Array.isArray(record.columns)) {
    field.columns = record.columns
      .map((item) => asRecord(item))
      .map((item) => ({ key: asString(item.key), label: asString(item.label, asString(item.key)) }))
      .filter((item) => Boolean(item.key))
  }
  return field
}

/**
 * 规范化行内字段映射。
 *
 * 只保留 `{ key, title }` 两项且都非空的条目：模型 / 用户偶尔会输出空 key，
 * 那会让属性面板里冒出一个没有名字的下拉，完全不知道怎么用。
 */
function normalizeMapFields(raw: unknown): Array<{ key: string; title: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const fields = raw
    .map((item) => asRecord(item))
    .map((item) => ({ key: asString(item.key).trim(), title: asString(item.title).trim() }))
    .filter((item) => item.key)
    .map((item) => ({ key: item.key.slice(0, 40), title: (item.title || item.key).slice(0, 40) }))
  return fields.length ? fields : undefined
}

function normalizeGroups(raw: unknown): LowCodePropGroup[] {
  const groups: LowCodePropGroup[] = []
  const list = Array.isArray(raw) ? raw : []
  for (const entry of list) {
    const record = asRecord(entry)
    const key = asString(record.key, `group-${groups.length}`)
    const title = asString(record.title, '属性')
    const fieldsRecord = asRecord(record.fields)
    const fields: Record<string, LowCodeFieldSchema> = {}
    for (const [fieldKey, fieldRaw] of Object.entries(fieldsRecord)) {
      const field = normalizeField(fieldRaw)
      if (field) fields[fieldKey] = field
    }
    if (!Object.keys(fields).length) continue
    groups.push({ key, title, fields })
  }
  return groups
}

/**
 * 规范化「可交互元素」清单。
 *
 * 只保留 `{ key, title }` 且 key 非空的条目：key 会落到 DOM 的 `data-lc-el` 上，
 * 空了就等于事件永远命中不到元素，这种「看起来配好了但不生效」最难排查。
 */
function normalizeElements(raw: unknown): LowCodeElementSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const elements = raw
    .map((item) => asRecord(item))
    .map((item) => ({
      key: asString(item.key).trim(),
      title: asString(item.title).trim(),
      perRow: item.perRow === true,
    }))
    .filter((item) => item.key)
    .map((item) => ({
      key: item.key.slice(0, 60),
      title: (item.title || item.key).slice(0, 40),
      ...(item.perRow ? { perRow: true } : {}),
    }))
  return elements.length ? elements.slice(0, 20) : undefined
}

export interface NormalizeProtocolOptions {
  /**
   * 指定的协议 id。
   *
   * 不传 = 新建（自动生成 `custom.<uuid>`）；传了 = 覆盖已有自定义模块，
   * 必须沿用原 id，否则页面里已有模块实例的 `protocolId` 会当场指向不存在的协议。
   */
  id?: string
  /** 指定版本号（二次编辑时由调用方 +1，便于用户看懂「改过几版」） */
  version?: number
}

/**
 * 把一份「可能是人写的 / 模型写的」JSON 对象规范成一个一定可用的协议。
 *
 * 兜底策略：propsSchema 完全为空时，补一个 `text` 属性 + 一段纯文本模板 ——
 * 这样即使输入胡言乱语，用户拖进去看到的也是「一个能改文字的模块」，
 * 而不是一个报错的空白框。
 */
export function normalizeProtocol(
  raw: unknown,
  category: LowCodeCategory,
  options: NormalizeProtocolOptions = {},
): LowCodeProtocol {
  const record = asRecord(raw)
  const name = asString(record.name, '').trim() || '自定义模块'
  const groups = normalizeGroups(asRecord(record.propsSchema).groups)
  const renderRaw = asRecord(record.render)
  const template = asString(renderRaw.template, '').trim()

  const propsSchema = groups.length
    ? { groups }
    : {
        groups: [
          {
            key: 'content',
            title: '内容',
            fields: {
              text: { type: 'string' as const, title: '文本', default: '自定义模块', bindable: true },
            },
          },
        ],
      }

  const finalTemplate = template || '<div style="padding:8px 0">{{props.text}}</div>'

  const dataRaw = asRecord(record.data)
  const accepts = Array.isArray(dataRaw.accepts)
    ? dataRaw.accepts.filter((item) => item === 'http' || item === 'base')
    : []
  let binding = asString(dataRaw.binding)

  /**
   * `data.binding` 与「属性上的 `bindable`」必须同时成立，否则这个模块看起来
   * 完全绑不上数据 —— 而属性面板里那个「⛓ 绑定数据源」按钮只在 `field.bindable`
   * 为真时才渲染。两种坏组合：
   *
   *  - `binding` 指到一个**存在但没标 bindable** 的字段：面板里连按钮都没有，
   *    用户没有任何入口；
   *  - `binding` 指到一个**不存在**的字段：绑定永远落不到任何属性上。
   *
   * 都直接修协议。前一种补 `bindable`（`binding` 本身就表达了意图）；
   * 后一种改成「第一个 bindable 的数组属性」，没有可用的就清空。
   */
  const fieldOf = (key: string) => {
    for (const group of propsSchema.groups) {
      const field = group.fields[key]
      if (field) return field
    }
    return undefined
  }
  const bindableArrayKey = () => {
    for (const group of propsSchema.groups) {
      for (const [key, field] of Object.entries(group.fields)) {
        if (field.bindable && field.type === 'list') return key
      }
    }
    return ''
  }

  if (binding) {
    const field = fieldOf(binding)
    if (field) {
      if (!field.bindable) field.bindable = true
    } else {
      binding = bindableArrayKey()
    }
  }

  const hasBindable = propsSchema.groups.some((group) =>
    Object.values(group.fields).some((field) => field.bindable),
  )

  const id = options.id?.trim()

  return {
    id: id || `custom.${crypto.randomUUID()}`,
    name: name.slice(0, 16),
    category: PROTOCOL_CATEGORIES.includes(category) ? category : 'custom',
    icon: asString(record.icon, '✦').slice(0, 2) || '✦',
    description: asString(record.description, '').slice(0, 120),
    version: options.version && options.version > 0 ? Math.round(options.version) : 1,
    builtin: false,
    propsSchema,
    render: {
      engine: 'html',
      template: finalTemplate.slice(0, 20_000),
    },
    data:
      hasBindable || accepts.length
        ? {
            accepts: accepts.length ? (accepts as Array<'http' | 'base'>) : ['http', 'base'],
            binding: binding || undefined,
            shape: asString(dataRaw.shape) || undefined,
            mapFields: normalizeMapFields(dataRaw.mapFields),
          }
        : undefined,
    elements: normalizeElements(record.elements),
    docs: asString(record.docs, '').slice(0, 600),
  }
}

export type ProtocolSourceParseResult =
  | { ok: true; protocol: LowCodeProtocol }
  | { ok: false; error: string }

/**
 * 把编辑器里的一段 JSON 源码解析成协议。
 *
 * 为什么必须严格 `JSON.parse`（而不是走 `parseLooseJson`）：这段源码要落库、
 * 要分享、要能被别的系统读，允许单引号 / 尾逗号只会让用户写出「在我这儿能用、
 * 拷出去就坏」的文件。编辑器本身用的是带校验的 `json` 语言，红线与这里的报错同源。
 */
export function parseProtocolSource(
  text: string,
  options: NormalizeProtocolOptions = {},
): ProtocolSourceParseResult {
  const source = String(text ?? '').trim()
  if (!source) return { ok: false, error: '源码为空，先粘贴或写一段模块 JSON' }
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch (error) {
    return {
      ok: false,
      error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '顶层必须是一个 JSON 对象（以 { 开头、} 结尾）' }
  }
  const record = raw as Record<string, unknown>
  const category = asString(record.category, 'custom') as LowCodeCategory
  return { ok: true, protocol: normalizeProtocol(raw, category, options) }
}

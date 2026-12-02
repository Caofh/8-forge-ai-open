/**
 * 数据源请求的组装规则 —— 「接口定义 + 模块覆盖」合并成一次真实调用。
 *
 * 背景：早期把 `method / url / headers / body / path` 全部存在**页面级数据源**上，
 * 于是「同一个接口要传不同参数」只能靠复制出「接口2」「接口3」来硬凑，
 * 而且参数永远无法跟页面数据联动（点了某一行想按这一行的 id 再查一次，做不到）。
 *
 * 现在的分层：
 *  - 页面级数据源 = **接口定义**：接口类型、名称、地址、默认请求头、默认参数、默认取值路径；
 *  - 绑定上的 `request` = **调用覆盖**：这次调用额外/替换的参数、header、body、method；
 *  - 合并规则固定为「默认 → 覆盖」，两处都能改也说得清谁生效。
 *
 * 三处必须共用这一份实现，否则会出现「编辑器里对、产物里错」：
 *  1. 渲染层 `useLowCodePage`（编辑器画布 / 预览快照）；
 *  2. 主进程 `electron/lowcode/data-source.ts`（实际发请求）；
 *  3. 产物运行时 `dynamic-runtime.ts` 里的字符串脚本（该脚本是字符串常量，
 *     无法 import，按既有惯例内联同一套逻辑 —— 改这里时务必同步那一段）。
 */

import { getByPath } from './utils'
import { MODULE_VAR_SOURCE_VALUE } from './vars'
import type {
  LowCodeDataSource,
  LowCodePage,
  LowCodeRequestOverride,
  LowCodeRequestParam,
} from './types'

/** 可插值的「来源」：页面基座数据（底稿 + 初始化注入） */
export type LowCodeInterpolationScope = Record<string, unknown>

/**
 * 「本模块变量」的来源 —— `window.__LC_MODULES__[blockId]` 的那份内容。
 *
 * 为什么不把模块变量直接并进 scope（基座）里，而要单独开一个参数：
 *  - 基座是**页面级**的，模块变量是**模块级**的。并进去之后，两个模块都叫
 *    `articles` 就成了「谁先渲染谁生效」，而这正是 `vars.ts` 按模块隔离
 *    刻意避免的问题；
 *  - 并进去还会污染 `{{articles}}` 这个既有写法 —— 老页面里它读基座，
 *    忽然变成读某个模块的私有变量，属于静默改语义。
 *
 * 所以语法上就分开：`{{key}}` 只读基座，`{{@key}}` 只读本模块命名空间。
 */
export type LowCodeBlockVarScope = Record<string, unknown>

/**
 * `{{@name}}` 里的那个 `@`：取「本模块」命名空间。
 *
 * 为什么需要这个前缀（真实需求）：模块绑定上的「本次调用参数」想传
 * 「本模块算出来的值」（比如把列表第一行的 id 带给详情接口），
 * 而这个值既不在基座里、也不是字面量 —— `{{key}}` 取不到，只能去
 * 控制台里抄 `window.__LC_MODULES__["<uuid>"].xxx` 硬编码，换个模块就错。
 */
const BLOCK_VAR_PREFIX = '@'

/** 一个 token 是不是「本模块变量」（`@name` / `@a.b`） */
export function isBlockVarToken(token: string): boolean {
  return token.startsWith(BLOCK_VAR_PREFIX)
}

/**
 * 从一段可插值文本里摘出引用到的本模块变量名（不含 `@`，保持书写顺序）。
 *
 * 用途有两个：
 *  - `callKeyOf` 据此判断「这条调用是否与模块身份有关」，从而把 blockId
 *    编进缓存键（两个模块写同样一段 `{{@rowId}}`、值却不同，必须是两次调用）；
 *  - 运行时据此判断「数据回来后要不要按新的变量值再取一次」。
 */
export function blockVarRefsOf(input?: string | null): string[] {
  const text = input == null ? '' : String(input)
  if (!text || text.indexOf(`{{`) < 0) return []
  const names: string[] = []
  const pattern = /\{\{\s*@\s*([^{}]+?)\s*\}\}/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    const token = match[1].trim()
    if (token && !names.includes(token)) names.push(token)
  }
  return names
}

/** 一份调用覆盖里是否引用了本模块变量（query / headers / body 都算） */
export function hasBlockVarRefs(request?: LowCodeRequestOverride | null): boolean {
  if (!request) return false
  for (const item of paramList(request.query)) {
    if (blockVarRefsOf(item.key).length || blockVarRefsOf(item.value).length) return true
  }
  for (const item of paramList(request.headers)) {
    if (blockVarRefsOf(item.key).length || blockVarRefsOf(item.value).length) return true
  }
  return blockVarRefsOf(request.body).length > 0
}

/** 覆盖里是否真的写了东西 —— 空对象等价于「不覆盖」 */
export function hasRequestOverride(request?: LowCodeRequestOverride | null): boolean {
  if (!request) return false
  if (request.method) return true
  if ((request.body ?? '').trim()) return true
  if (paramList(request.query).length) return true
  if (paramList(request.headers).length) return true
  return false
}

/**
 * 覆盖里是否有**任何一行**（含还没填参数名的空草稿行）。
 *
 * 与 `hasRequestOverride` 必须分开，两者的语义不是一回事：
 *  - `hasRequestOverride` 回答「这次调用和接口默认值有区别吗」——决定缓存键、
 *    是否多发一次请求，空 key 的行不算数（否则会拼出 `=undefined`）；
 *  - 本函数回答「编辑器里还有没有东西要给用户看」——用户点完「+ 参数」
 *    还没敲参数名，那一行是**草稿**，必须留在页面上，否则按钮看起来毫无反应
 *    （提交后立刻被判成空覆盖 → 整条 request 删掉 → 行消失）。
 *
 * 落盘时留一行空草稿是无害的：它不影响 `callKeyOf`、不影响 `paramList` 拼参数，
 * 只多出一个 `{ key: '', value: '' }`。
 */
export function hasRequestDraft(request?: LowCodeRequestOverride | null): boolean {
  if (!request) return false
  if (request.method) return true
  if ((request.body ?? '').trim()) return true
  if (Array.isArray(request.query) && request.query.length) return true
  if (Array.isArray(request.headers) && request.headers.length) return true
  return false
}

/**
 * 参数表规整：丢掉空 key，值统一成字符串。
 *
 * 之所以允许 `value` 是 undefined：用户在面板里刚点「+ 参数」还没填值，
 * 此时这条参数应当被**忽略**（而不是拼出一个 `a=undefined`，
 * 让接口莫名其妙报参数错误）。
 */
export function paramList(params?: LowCodeRequestParam[] | null): LowCodeRequestParam[] {
  if (!Array.isArray(params)) return []
  const output: LowCodeRequestParam[] = []
  for (const item of params) {
    const key = String(item?.key ?? '').trim()
    if (!key) continue
    output.push({ key, value: item?.value == null ? '' : String(item.value) })
  }
  return output
}

/**
 * 把「覆盖」合到「默认」上，得到这次调用真正要用的参数。
 *
 * - query / headers：**按 key 覆盖**，覆盖里没有的沿用默认；
 * - body / method：非空即整体替换（body 没法逐字段合，半合并比整体替换更难解释）。
 */
export function mergeRequest(
  base: {
    method: string
    query?: LowCodeRequestParam[]
    headers?: Record<string, string> | LowCodeRequestParam[]
    body?: string
  },
  override?: LowCodeRequestOverride | null,
): {
  method: string
  query: LowCodeRequestParam[]
  headers: Record<string, string>
  body: string
} {
  const query = new Map<string, string>()
  for (const item of paramList(base.query)) query.set(item.key, item.value)
  for (const item of paramList(override?.query)) query.set(item.key, item.value)

  const headers: Record<string, string> = {
    ...(Array.isArray(base.headers) ? paramsToHeaders(base.headers) : (base.headers ?? {})),
  }
  for (const item of paramList(override?.headers)) headers[item.key] = item.value

  const overrideBody = (override?.body ?? '').trim()
  return {
    method: override?.method || base.method || 'GET',
    query: [...query.entries()].map(([key, value]) => ({ key, value })),
    headers,
    body: overrideBody || (base.body ?? ''),
  }
}

/**
 * `{{path}}` 插值 —— 让参数跟着页面数据走。
 *
 * 支持的写法：
 *  - `{{currentId}}` / `{{user.id}}`：从页面基座取（含初始化注入的数据）；
 *  - `{{@rowId}}` / `{{@row.id}}`：从**本模块变量**取（属性上配的变量 +
 *    `ctx.var()` 写的，即 `window.__LC_MODULES__[blockId]` 那份）；
 *  - `{{$timestamp}}`：毫秒时间戳（接口常用它防缓存）；
 *  - `{{$now}}`：ISO 时间字符串。
 *
 * `@` 与不带 `@` 是**两个互不兜底的命名空间**，刻意不做「基座取不到就回落到
 * 模块变量」（或反过来）：
 *  - 兜底会让 `{{title}}` 在「基座恰好没这个 key」时悄悄读到某个模块的私有值，
 *    而用户以为自己读的是基座 —— 参数错得没有任何提示；
 *  - 两个模块都声明 `articles` 时，兜底等于「谁先渲染谁生效」，无法解释。
 * 想读哪一个，写清楚是哪一个。
 *
 * 取不到值时的处理刻意是**空串**而不是保留原样：
 * 保留 `{{currentId}}` 发给服务端只会得到一个「参数格式错误」，
 * 空串至少是「没传这个参数」，排查方向清楚得多。
 */
export function interpolateValue(
  input: string,
  scope: LowCodeInterpolationScope | undefined,
  blockVars?: LowCodeBlockVarScope | undefined,
): string {
  if (!input || input.indexOf('{{') < 0) return input
  return String(input).replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, raw: string) => {
    const token = raw.trim()
    if (!token) return ''
    if (token === '$timestamp') return String(Date.now())
    if (token === '$now') return new Date().toISOString()
    /**
     * `{{@name}}` 只查本模块命名空间，**不**回落到基座。
     * 名字为空（用户写了 `{{@}}`）时按「取不到」处理，与其它空 token 一致。
     */
    const fromBlock = isBlockVarToken(token)
    const path = fromBlock ? token.slice(BLOCK_VAR_PREFIX.length).trim() : token
    const source = fromBlock ? (blockVars ?? {}) : (scope ?? {})
    const value = path ? getByPath(source, path) : undefined
    if (value == null) return ''
    if (typeof value === 'object') {
      try {
        return JSON.stringify(value)
      } catch {
        return ''
      }
    }
    return String(value)
  })
}

/** 对整份覆盖做插值（URL / query / headers / body 都要走一遍） */
export function interpolateRequest(
  request: LowCodeRequestOverride | undefined,
  scope: LowCodeInterpolationScope | undefined,
  blockVars?: LowCodeBlockVarScope | undefined,
): LowCodeRequestOverride | undefined {
  if (!request) return undefined
  const output: LowCodeRequestOverride = {}
  if (request.method) output.method = request.method
  const query = paramList(request.query).map((item) => ({
    key: interpolateValue(item.key, scope, blockVars),
    value: interpolateValue(item.value, scope, blockVars),
  }))
  if (query.length) output.query = query
  const headers = paramList(request.headers).map((item) => ({
    key: interpolateValue(item.key, scope, blockVars),
    value: interpolateValue(item.value, scope, blockVars),
  }))
  if (headers.length) output.headers = headers
  if (request.body) output.body = interpolateValue(request.body, scope, blockVars)
  return hasRequestOverride(output) ? output : undefined
}

/* ------------------------------------------------ 地址里自带的参数 */

interface UrlToken {
  key: string
  value: string
  /** 用户原样写的 `k=v` 片段（保持原始编码，未覆盖时原样拼回） */
  raw: string
}

function decodeParam(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    // 非法百分号编码（用户手改地址时常见）按原样处理，不要因此让整次请求失败
    return text
  }
}

/**
 * 拆地址：`https://a/b?x=1&y=2#top` → `{ base, hash, params }`。
 *
 * `raw` 保留用户在地址里写的原始编码：未被覆盖的参数**原样**拼回去，
 * 避免把 `select=a,b` 的逗号重新编码（有些接口的签名校验对编码形态敏感）。
 *
 * 参数区里多余的 `?` 在这里就按 `&` 处理：`?r=1795?test=1` 是极常见的
 * 手误粘贴，若不在拆的时候就纠正，`test` 会连同 `?` 一起被算进 `r` 的值里，
 * 于是「覆盖 test」也就无从谈起（它压根不算一个参数名）。
 */
function splitUrl(url: string): { base: string; hash: string; params: UrlToken[] } {
  const raw = String(url ?? '')
  const hashAt = raw.indexOf('#')
  const head = hashAt >= 0 ? raw.slice(0, hashAt) : raw
  const hash = hashAt >= 0 ? raw.slice(hashAt) : ''
  const qAt = head.indexOf('?')
  if (qAt < 0) return { base: head, hash, params: [] }
  const params: UrlToken[] = []
  const query = head.slice(qAt + 1).replace(/\?/g, '&')
  for (const chunk of query.split('&')) {
    if (!chunk) continue
    const eq = chunk.indexOf('=')
    const rawKey = eq >= 0 ? chunk.slice(0, eq) : chunk
    const rawValue = eq >= 0 ? chunk.slice(eq + 1) : ''
    params.push({ key: decodeParam(rawKey), value: decodeParam(rawValue), raw: chunk })
  }
  return { base: head.slice(0, qAt), hash, params }
}

/** 地址里已经写着的参数（面板展示「覆盖了地址里的哪个参数」时用） */
export function urlQueryOf(url: string): LowCodeRequestParam[] {
  return splitUrl(url).params.map((item) => ({ key: item.key, value: item.value }))
}

/**
 * 拼最终地址：**地址里的参数也参与合并**。
 *
 * 这是「模块覆盖参数不生效」的根因修复。接口地址里常直接写死调试参数
 * （`...?page=1&limit=20`），而 `mergeRequest` 只合并 `source.query` 数组，
 * 从来没解析过 URL —— 于是模块里填 `page=2` 会**追加**成 `page=1&...&page=2`，
 * 服务端取第一个，表现为「覆盖没生效，还多了一个参数」。
 *
 * 优先级：地址里的参数 < 接口默认参数（`source.query`）< 模块本次覆盖。
 * 同名只保留一份，位置沿用第一次出现的地方（避免参数顺序被打乱）。
 */
function composeCallUrl(
  url: string,
  params: LowCodeRequestParam[],
  scope?: LowCodeInterpolationScope,
  blockVars?: LowCodeBlockVarScope,
): string {
  const { base, hash, params: existing } = splitUrl(url)
  const order: string[] = []
  const rendered = new Map<string, string>()

  for (const item of existing) {
    if (!rendered.has(item.key)) order.push(item.key)
    // 地址里自己写的占位符（`?id={{id}}`）也要插值；没有占位符就保留原始文本
    rendered.set(
      item.key,
      item.raw.includes('{{')
        ? `${encodeURIComponent(interpolateValue(item.key, scope, blockVars))}=${encodeURIComponent(interpolateValue(item.value, scope, blockVars))}`
        : item.raw,
    )
  }
  for (const item of paramList(params)) {
    if (!rendered.has(item.key)) order.push(item.key)
    rendered.set(item.key, `${encodeURIComponent(item.key)}=${encodeURIComponent(item.value)}`)
  }

  const pairs = order
    .map((key) => rendered.get(key))
    .filter((item): item is string => !!item)
  return `${base}${pairs.length ? `?${pairs.join('&')}` : ''}${hash}`
}

/** 把查询参数拼到地址上（已有 `?` 用 `&`，并跳过空 key） */
export function appendQuery(
  url: string,
  query?: LowCodeRequestParam[] | null,
): string {
  const params = paramList(query)
  if (!params.length) return url
  const raw = String(url ?? '')
  const hashIndex = raw.indexOf('#')
  const head = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
  const hash = hashIndex >= 0 ? raw.slice(hashIndex) : ''
  const separator = head.includes('?') ? '&' : '?'
  const encoded = params
    .map((item) => `${encodeURIComponent(item.key)}=${encodeURIComponent(item.value)}`)
    .join('&')
  return `${head}${separator}${encoded}${hash}`
}

/** headers 对象 → 参数表（面板里统一用「一行一个」的表格编辑） */
export function headersToParams(headers?: Record<string, string>): LowCodeRequestParam[] {
  return Object.entries(headers ?? {}).map(([key, value]) => ({ key, value: String(value ?? '') }))
}

/** 参数表 → headers 对象 */
export function paramsToHeaders(params?: LowCodeRequestParam[] | null): Record<string, string> {
  const output: Record<string, string> = {}
  for (const item of paramList(params)) output[item.key] = item.value
  return output
}

/** 一次真实 HTTP 调用的全部内容（已合并、已插值、query 已拼进 url） */
export interface LowCodeHttpCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

/**
 * 组装一次真实调用 —— 编辑器、主进程、产物运行时都必须走这里。
 *
 * 顺序固定为「先插值、再合并、最后拼 query」：
 *  - 默认 query 里也可能有 `{{id}}`（接口定义上常见的调试值），
 *    不先插值就会把 `{{id}}` 原样发出去；
 *  - 合并必须在插值之后，否则「默认值被插值成空串」会把模块给的参数也覆盖掉。
 */
export function buildHttpCall(
  source: {
    method: string
    url: string
    query?: LowCodeRequestParam[]
    headers?: Record<string, string> | LowCodeRequestParam[]
    body?: string
  },
  request?: LowCodeRequestOverride | null,
  scope?: LowCodeInterpolationScope,
  /**
   * 本模块变量（`{{@name}}` 的取值来源）。
   *
   * 第四个参数而不是并进 scope：两者是不同层级的命名空间，混在一起会出现
   * 「基座没这个 key 就悄悄读模块私有值」这种无法解释的行为。
   */
  blockVars?: LowCodeBlockVarScope,
): LowCodeHttpCall {
  const merged = mergeRequest(
    {
      method: source.method || 'GET',
      // 接口定义上的默认 query 也要插值（调试地址里常写 ?id={{id}}）
      query: paramList(source.query).map((item) => ({
        key: interpolateValue(item.key, scope, blockVars),
        value: interpolateValue(item.value, scope, blockVars),
      })),
      headers: Array.isArray(source.headers)
        ? paramsToHeaders(source.headers)
        : (source.headers ?? {}),
      body: source.body,
    },
    interpolateRequest(request ?? undefined, scope, blockVars),
  )
  return {
    /**
     * 地址里的参数必须一起参与合并，否则模块覆盖会变成「追加」。
     * 详见 `composeCallUrl` 的注释（真实工单：`page=1` 与 `page=2` 同时发出）。
     */
    url: composeCallUrl(source.url ?? '', merged.query, scope, blockVars),
    method: merged.method,
    headers: merged.headers,
    body: merged.body,
  }
}

/**
 * 稳定序列化：同样的覆盖内容必须得到同一个字符串，
 * 否则「列表 A 和列表 B 配了同样的参数」会被当成两次不同的调用、重复请求。
 */
function stableStringify(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

/**
 * 一次调用的缓存键。
 *
 * 没有覆盖时就是 `sourceId` 本身（保持老页面、试跑、初始化动作的行为完全不变）；
 * 有覆盖时追加一段内容指纹 —— 同一个接口的两套参数各自缓存，互不覆盖。
 *
 * ── 为什么还要 blockId ──────────────────────────────────────────────
 * 覆盖里出现 `{{@rowId}}` 时，**同样的文字**在不同模块里求出的值是不同的
 * （各自命名空间）。只按文字算指纹的话，两个模块写同一段 `{{@rowId}}`
 * 会算出同一个键 —— 后到的结果覆盖先到的，表现为「A 模块显示了 B 的数据」。
 * 所以这种调用要把模块身份编进键里。
 *
 * 只在真有 `@` 引用时才加：没引用的调用键保持原样，
 * 老页面 / 初始化动作 / 试跑的缓存行为一个字节都不变。
 *
 * 注意这里编进去的是 **blockId 而不是变量值**：键必须在「编译期」
 * （`pageCallsOf` 构建调用清单时）就能算出来，而那时的值还不存在。
 */
export function callKeyOf(
  sourceId: string,
  request?: LowCodeRequestOverride | null,
  blockId?: string,
): string {
  if (!sourceId) return ''
  if (!hasRequestOverride(request)) return sourceId
  const identity = blockId && hasBlockVarRefs(request) ? `@${blockId}:` : ''
  return `${sourceId}::${identity}${stableStringify(request)}`
}

/** 页面里一次「将要发生」的调用 */
export interface LowCodeCall {
  /** 缓存键（= 结果表里的 key） */
  key: string
  sourceId: string
  /** 覆盖参数；缺省表示用接口定义的默认值 */
  request?: LowCodeRequestOverride
  /**
   * 发起这次调用的模块（只有模块绑定才有）。
   *
   * 运行时要靠它知道「`{{@变量}}` 该去哪个命名空间取值」；初始化动作 /
   * 全局变量这类「不属于某个模块」的调用没有这个字段。
   */
  blockId?: string
}

/**
 * 一个模块绑定对应的调用。
 *
 * `dataSourceId` 是历史字段的兜底，与 `bindingSourceId` 同一个语义：
 * 显式选了基座（`sourceId === ''`）时不产生 http 调用。
 */
export function callOfBinding(
  entry: { kind: string; sourceId?: string; request?: LowCodeRequestOverride } | undefined,
  fallbackSourceId: string | undefined,
  sources: LowCodeDataSource[],
  /**
   * 这条绑定属于哪个模块 —— 只有覆盖里引用了 `{{@变量}}` 时才影响缓存键。
   *
   * 不传就是「与模块身份无关」（老调用点 / 试跑），键的算法与改造前完全一致。
   */
  blockId?: string,
): LowCodeCall | null {
  if (!entry || entry.kind !== 'binding') return null
  /**
   * 「读本模块变量」不发请求：值已经在别的绑定那次调用里取回来了，
   * 这里若当成一个 sourceId 去找数据源，会得到「数据源不存在」或者
   * 凭空多打一次请求 —— 两种都是错的。
   */
  if (entry.sourceId === MODULE_VAR_SOURCE_VALUE) return null
  const sourceId = entry.sourceId === '' ? '' : (entry.sourceId ?? fallbackSourceId ?? '')
  if (!sourceId) return null
  const source = sources.find((item) => item.id === sourceId)
  if (!source || source.kind !== 'http') return null
  return {
    key: callKeyOf(sourceId, entry.request, blockId),
    sourceId,
    request: entry.request,
    ...(blockId ? { blockId } : {}),
  }
}

/**
 * 整份页面需要发出的全部接口调用（去重后）。
 *
 * 编辑器与产物运行时都按这一份清单请求，保证「编辑器请求了几次、产物就请求几次」。
 * 三类都要算进来：
 *  - 模块绑定（含它自己的覆盖参数）；
 *  - 模块全局变量（变量本身就是那份接口数据）；
 *  - 初始化动作（把接口结果注入基座，是页面主数据的入口）。
 */
export function pageCallsOf(page: LowCodePage | null | undefined): LowCodeCall[] {
  if (!page) return []
  const sources = (page.dataSources ?? []).filter(
    (source): source is Extract<LowCodeDataSource, { kind: 'http' }> => source.kind === 'http',
  )
  const ids = new Set(sources.map((source) => source.id))
  const calls = new Map<string, LowCodeCall>()

  const add = (call: LowCodeCall | null) => {
    if (!call || !ids.has(call.sourceId)) return
    if (!calls.has(call.key)) calls.set(call.key, call)
  }

  for (const block of page.blocks ?? []) {
    for (const entry of Object.values(block.props ?? {})) {
      add(callOfBinding(entry, block.dataSourceId, sources, block.id))
    }
    /**
     * 全局变量声明在绑定上，因此它读的就是**那条绑定那次调用**的结果。
     *
     * 这里必须把变量所在绑定的参数覆盖一起带上：
     *  - 不带的话，一个「配了 type=1、又声明了变量」的绑定会算出两条调用
     *    （`src::指纹` 与 `src`），多出来的那条用的是接口默认参数 ——
     *    多一个请求，而且变量读到的可能是默认参数那份数据；
     *  - 带上以后，它的键与绑定那条完全相同，`add` 直接按 key 去重，
     *    于是「变量和绑定同源同参」永远只发一次请求。
     */
    for (const item of blockVarsSafe(block)) {
      if (!item.sourceId || !ids.has(item.sourceId)) continue
      add({
        key: callKeyOf(item.sourceId, item.request, block.id),
        sourceId: item.sourceId,
        request: item.request,
        blockId: block.id,
      })
    }
  }
  for (const action of page.initActions ?? []) {
    if (!action.sourceId || !ids.has(action.sourceId)) continue
    add({ key: action.sourceId, sourceId: action.sourceId })
  }
  return [...calls.values()]
}

/**
 * 模块变量清单（延迟读取，避免 request.ts ↔ vars.ts 的循环 import 影响初始化顺序）。
 */
function blockVarsSafe(block: {
  props?: Record<
    string,
    {
      kind: string
      sourceId?: string
      global?: string
      path?: string
      request?: LowCodeRequestOverride
    }
  >
}): Array<{ sourceId: string; path: string; request?: LowCodeRequestOverride }> {
  const output: Array<{ sourceId: string; path: string; request?: LowCodeRequestOverride }> = []
  for (const entry of Object.values(block.props ?? {})) {
    if (!entry || entry.kind !== 'binding') continue
    /* 读本模块变量不发请求（值来自本模块别的绑定），见 callOfBinding 的说明 */
    if (entry.sourceId === MODULE_VAR_SOURCE_VALUE) continue
    if (!(entry.global ?? '').trim()) continue
    output.push({
      sourceId: entry.sourceId ?? '',
      path: entry.path ?? '',
      request: entry.request,
    })
  }
  return output
}

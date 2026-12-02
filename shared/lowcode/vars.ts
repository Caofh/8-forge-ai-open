/**
 * 模块级「全局变量」。
 *
 * 目标：模块的事件代码里能像读普通全局变量一样读「这个模块的接口数据」和
 * 「页面基座数据」，不必每次都写 `ctx.data` / `ctx.page`：
 *
 *   ctx.toast(articles[0].article_name)   // articles 是用户配的变量名
 *
 * ── 为什么必须按模块隔离 ──────────────────────────────────────────────
 * 全局变量是 `window` 上的命名空间。若所有模块共用一个扁平命名空间，
 * 两个列表都叫 `articles` 就会互相覆盖，且「谁最后渲染谁生效」——
 * 这种 bug 在编辑器里完全看不出来（事件代码只在自己模块里跑）。
 * 所以每个模块有自己的命名空间：
 *
 *   window.__LC_MODULES__['<blockId>'].articles
 *
 * 而模块自己的事件代码里，变量名会被**作为函数形参注入**（见 `dynamic-runtime.ts`），
 * 于是可以直接写 `articles`，同时又不影响别的模块。
 *
 * ── 变量从哪来 ────────────────────────────────────────────────────────
 * 变量挂在**属性绑定**上（`LowCodePropValue.global`），不是挂在数据源上：
 *  - 数据源是页面级的，一个接口可能被多个模块用，挂在那里就没有「模块级」可言；
 *  - 而「取哪一段」（path）本来就是绑定级的信息，变量要跟着它走才一致。
 * 所以「接口 / 基座 + 取值路径 + 全局变量名」这三项始终在同一处配置。
 */

import type { LowCodeBlockInstance, LowCodeRequestOverride } from './types'

/** 挂在 `window` 上的命名空间根 */
export const MODULE_VARS_ROOT = '__LC_MODULES__'

/**
 * 绑定里「读本模块变量」用的哨兵 sourceId。
 *
 * 为什么还要多一个数据来源：模块的初始化代码把接口数据加工成图表要的形状、
 * 或者某个属性上配了「全局变量」之后，另一个属性想直接显示这份**已算好的值**
 * （比如列表的首行标题、加工后的总数）。没有这一档时，用户只能把同一段取数
 * 再绑一遍，或者写 `ctx.setProp` 手动搬运 —— 前者等于请求两份、后者写完就
 * 看不见来源了。
 *
 * 用哨兵字符串而不是新增字段：绑定的求值链路（编辑器 / 产物 / 预览）都只认
 * `sourceId` 一个入口，加第二个「来源字段」意味着每条链路都要判两次，且
 * 老页面里两个字段同时存在时说不清谁生效。`__base__` 已经是同一套做法。
 */
export const MODULE_VAR_SOURCE_VALUE = '__module_vars__'

/** 这条绑定是不是「读本模块变量」 */
export function isModuleVarBinding(entry: { kind?: string; sourceId?: string } | undefined | null): boolean {
  return !!entry && entry.kind === 'binding' && entry.sourceId === MODULE_VAR_SOURCE_VALUE
}

/**
 * 拆「读本模块变量」的取值路径：`articles.0.title` → 变量 `articles` + 子路径 `0.title`。
 *
 * 变量名必须是路径的第一段，因为它要作为命名空间里的 key 去查；剩下的部分
 * 复用 `getByPath` 的同一套规则（`a.b` / `a[0].b` 都认），用户不必学第二种写法。
 */
export function splitModuleVarPath(path: string | undefined | null): { name: string; rest: string } {
  const text = String(path ?? '').trim()
  if (!text) return { name: '', rest: '' }
  const match = /^([^.[\]]+)([\s\S]*)$/.exec(text)
  if (!match) return { name: '', rest: '' }
  return { name: match[1].trim(), rest: match[2].replace(/^\./, '').trim() }
}

/** 事件代码里始终可用的两个内置变量名 */
export const RESERVED_VARS = ['data', 'page'] as const

/**
 * 不能作为裸标识符注入的名字。
 *
 * 不只是语法关键字：`ctx` / `window` / `document` / `event` 这些在事件函数里
 * 已经存在，同名形参会把宿主提供的东西整个遮住 —— 用户写 `ctx.toast()` 会突然报错，
 * 而且报错信息完全指不到「变量名重了」这件事上。
 */
const FORBIDDEN_NAMES = new Set([
  ...RESERVED_VARS,
  'ctx',
  'event',
  'window',
  'document',
  'globalThis',
  'console',
  'alert',
  'fetch',
  'this',
  // 语法关键字
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'return',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var',
  'void', 'while', 'with', 'yield', 'await', 'async', 'static', 'get', 'set',
])

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** 能不能直接当裸标识符用（`articles` 可以，`my-list` / `1st` 不行） */
export function isUsableVarName(name: string | undefined | null): boolean {
  const value = (name ?? '').trim()
  if (!value) return false
  if (!IDENTIFIER.test(value)) return false
  return !FORBIDDEN_NAMES.has(value)
}

/**
 * 把用户随手写的名字规范成合法标识符。
 *
 * 不静默丢弃：用户填了 `my list` 却什么都拿不到，会以为功能坏了。
 * 这里把它改成 `my_list` 并在界面上回显规范后的名字（见属性面板的提示）。
 */
export function normalizeVarName(raw: string | undefined | null): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  // 非法字符统一变下划线，数字开头前面补 _
  let name = value.replace(/[^A-Za-z0-9_$]/g, '_')
  if (!name) return ''
  if (!/^[A-Za-z_$]/.test(name)) name = `_${name}`
  if (FORBIDDEN_NAMES.has(name)) name = `${name}_var`
  return name
}

/** 变量名为什么不合法（给属性面板提示；合法时返回空串） */
export function varNameProblem(raw: string | undefined | null): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  if (!IDENTIFIER.test(value)) {
    return `「${value}」不是合法的变量名（只能用字母、数字、下划线和 $，且不能以数字开头），会规范成「${normalizeVarName(value)}」`
  }
  if (FORBIDDEN_NAMES.has(value)) {
    return `「${value}」是保留名（${RESERVED_VARS.includes(value as 'data' | 'page') ? '内置变量' : '语法关键字或宿主对象'}），会规范成「${normalizeVarName(value)}」`
  }
  return ''
}

/**
 * 模块命名空间的完整访问路径 —— 属性面板据此告诉用户「这个变量在 window 上叫什么」。
 *
 * 用 `JSON.stringify` 包 blockId：id 是 UUID，带引号才在控制台里能直接复制执行。
 */
export function moduleNamespacePath(blockId: string): string {
  return `window.${MODULE_VARS_ROOT}[${JSON.stringify(blockId)}]`
}

/**
 * 代码里取「当前模块 id」的唯一写法 —— 面板提示、默认代码注释共用这一份。
 *
 * 为什么要固定成一个名字：模块 id 是运行时才知道的，用户在写代码时看不到，
 * 于是最常见的做法是去 JSON 页签里抄一串 UUID 硬编码进代码 —— 复制模块之后
 * 那串 id 就错了，而错误形式是「变量写到了别的模块的命名空间里」，静默失效。
 * 统一走 `ctx.block.id`，复制模块时什么都不用改。
 *
 * 补充说明（写进提示文案里）：这段代码在**事件 / 模块初始化代码**里都成立，
 * 但页面初始化代码拿不到它 —— 那时还没有「当前模块」这个概念。
 */
export const MODULE_ID_ACCESSOR = 'ctx.block.id'

/** 一个模块上声明的全局变量 */
export interface LowCodeBlockVar {
  /** 规范后的变量名（裸标识符可用） */
  name: string
  /** 用户填写的原始值（用于回显，可能不合法） */
  raw: string
  /** 变量挂在哪个属性上（`text` / `items` …） */
  propKey: string
  /** 数据源 id；空串 = 页面基座 */
  sourceId: string
  /** 取值路径 */
  path: string
  /**
   * 这次调用的参数覆盖（与它所在的绑定同一份）。
   *
   * 变量必须跟着走：同一个接口在列表上配 `type=1`、在图表上配 `type=2`，
   * 两个模块各自声明变量时，读到的必须是**自己那次调用**的结果。
   */
  request?: LowCodeRequestOverride
  /**
   * 该属性在界面上叫什么（如「副标题」）。
   *
   * 由属性面板按协议的 `propsSchema` 补上 —— 共享层这一块刻意不认识协议，
   * 但「谁占用了这个名字」必须用人话属性名回答，写 `props.sub` 用户看不懂。
   */
  propTitle?: string
}

/**
 * 一个模块声明的全部变量，**不去重**、按属性书写顺序。
 *
 * 属性面板要展示「本模块已有变量」清单，重名项必须都在 ——
 * 去重后只剩最后一个，用户看到列表里只有一个 `articles`，
 * 就完全无法理解「为什么改副标题上的那个不生效」。
 */
export function blockVarEntries(block: LowCodeBlockInstance | null | undefined): LowCodeBlockVar[] {
  if (!block) return []
  const list: LowCodeBlockVar[] = []
  for (const [propKey, entry] of Object.entries(block.props ?? {})) {
    if (entry?.kind !== 'binding') continue
    /**
     * 「读本模块变量」的绑定不产生变量：它是在**消费**已有的变量，
     * 若也登记成一个变量，就成了「变量指向它自己」，取值永远是 undefined。
     * 属性面板在这种绑定下也不会给「全局变量」输入框。
     */
    if (isModuleVarBinding(entry)) continue
    const raw = (entry.global ?? '').trim()
    if (!raw) continue
    const name = normalizeVarName(raw)
    if (!name) continue
    list.push({
      name,
      raw,
      propKey,
      sourceId: entry.sourceId ?? '',
      path: entry.path ?? '',
      request: entry.request,
    })
  }
  return list
}

/**
 * 收集一个模块声明的全部全局变量（同名只留最后一个）。
 *
 * 同名变量**后者覆盖前者**（按属性在 JSON 里的顺序）：允许覆盖是必要的 ——
 * 用户可能先给 `text` 配了 `articles`，后来改到 `items` 上，中途两个都存在；
 * 静默取第一个会让「我明明改了却不生效」。属性面板会检测重名并提示。
 */
export function blockVars(block: LowCodeBlockInstance | null | undefined): LowCodeBlockVar[] {
  const byName = new Map<string, LowCodeBlockVar>()
  for (const entry of blockVarEntries(block)) byName.set(entry.name, entry)
  return [...byName.values()]
}

/**
 * 「变量名 → 属性 key」别名表。
 *
 * 为什么需要它：属性面板上给绑定配了全局变量之后，用户眼睛看到的名字是
 * **变量名**（`titleMain`），不是属性本身的 key（`sub`）。于是照着提示写
 * `ctx.setProp('titleMain', 888)` 时，lookup 在 `block.props` 里找不到这个名字，
 * 写入落到一个不存在的属性上 —— 页面一点反应都没有，控制台也不报错。
 *
 * 这里把变量名也认成该属性的别名，两种写法都能改到同一处。
 * 原始名（未规范化的，如 `my name`）也一并登记，避免用户照抄自己填的那串文字时失效。
 */
export function propAliasOf(block: LowCodeBlockInstance | null | undefined): Record<string, string> {
  const alias: Record<string, string> = {}
  for (const item of blockVars(block)) {
    if (!item.propKey) continue
    if (!alias[item.name]) alias[item.name] = item.propKey
    if (item.raw && item.raw !== item.name && !alias[item.raw]) alias[item.raw] = item.propKey
  }
  return alias
}

/** 重名的变量名（属性面板用它给一句提示，否则「改了不生效」无法解释） */
export function duplicateVarNames(block: LowCodeBlockInstance | null | undefined): string[] {
  const seen = new Map<string, number>()
  for (const entry of Object.values(block?.props ?? {})) {
    if (entry?.kind !== 'binding') continue
    const raw = (entry.global ?? '').trim()
    if (!raw) continue
    const name = normalizeVarName(raw)
    seen.set(name, (seen.get(name) ?? 0) + 1)
  }
  return [...seen.entries()].filter(([, count]) => count > 1).map(([name]) => name)
}

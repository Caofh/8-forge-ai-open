/**
 * 模块间通信（页面内事件总线）。
 *
 * 目标：让「A 模块里发生了一件事」能被「B 模块」或「页面」接手，而不是只能靠
 * 改基座（ctx.set）绕一圈 —— 基座是**共享数据**，用它传信号会留下一个
 * 「这条 key 到底属于谁」的烂摊子，而且只能传值、传不了「发生了一次」这件事
 * （同一个值连续写两次，读的人分不出是两次还是没变）。
 *
 *   // 模块 A：点在列表某一行
 *   ctx.emit('row-picked', ctx.row)
 *
 *   // 模块 B（或页面）：接住它
 *   ctx.on('row-picked', (row, meta) => {
 *     ctx.setProp('text', row.title)
 *     ctx.log('来自', meta.from.title)
 *   })
 *
 * ── 三个设计约定 ──────────────────────────────────────────────────────
 *
 * 1. **同步广播**。emit 返回时所有监听器都跑完了，所以「先 emit 再读结果」成立：
 *    页面代码 emit 之后紧接着读基座，拿到的是监听器写完的值。异步派发会让
 *    用户写出「时序对了才对、时快时慢就错」的代码，那种问题没法自己查。
 *
 * 2. **监听要先注册**（唯一的时序陷阱）。运行顺序是「页面代码 → 各模块代码」，
 *    因此「页面 emit、模块 on」注定漏 —— 模块那段还没跑。为此 emit 支持
 *    `{ retain: true }`：保留这次的值，之后注册的监听器会立刻被回调一次。
 *    反过来（模块 emit、页面 on）天然成立，页面代码最先跑。
 *
 * 3. **按作用域可取消**。on 返回取消函数；`off(name)` 取消本作用域对该事件的
 *    全部监听。事件里反复 on 会累积监听器（点一次多一个），所以事件回调里
 *    注册时必须能撤 —— 这是 on 一定返回函数、而不是「注册完就不管」的原因。
 *
 * ── 为什么编辑器与产物各有一份实现 ────────────────────────────────────
 * 产物里那段运行时是 String.raw 模板里的纯 ES5（不能 import），所以
 * `dynamic-runtime.ts` 有一份等价实现。两边行为必须一致，判据是这里的测试
 * （`scripts/lowcode-verify-bus*.mjs`）—— 与渲染三份画法的处理方式相同。
 */

import type { LowCodeBlockInstance } from './types'

/** 页面级作用域的所有者名（模块所有者是 block.id，不会与它撞名） */
export const PAGE_OWNER = 'page'

/** 监听器收到第二个参数（事件元信息）的样子 */
export interface LowCodeBusMeta {
  /** 事件名 */
  name: string
  /** 发射方模块；页面级发射时为 null */
  from: { id: string; title: string; protocolId: string } | null
  /** 发射方作用域：页面 / 模块 */
  scope: 'page' | 'block'
  /** 发射时刻（毫秒） */
  at: number
  /** 本页第几次发射（从 1 开始），日志里对时间点用 */
  seq: number
  /**
   * 这次发射**同步命中了几个监听器**。
   *
   * 这是「发射历史」面板最有用的一列：`ctx.emit('row-picked')` 写完没反应时，
   * 只有两种可能 —— 名字打错（命中 0 个）或者监听器里写错了（命中 ≥1 个但没效果）。
   * 之前只有事件名，两种情况的记录长得一模一样，用户只能靠猜。
   *
   * 允许为空：`trace()` 返回的对象里它总会被 emit 填上，
   * 但历史记录是同一个对象引用（`retain` 也存它），所以类型上给可选更安全。
   */
  listeners?: number
  /**
   * 这次发射带的 payload 的一行预览（已截断）。
   *
   * 为什么存字符串而不存原始值：历史要留 50 条，存引用会让用户数据一直被
   * 总线的数组拴住（包括已从页面删掉的模块数据），而且面板里显示不了对象。
   * 截断到 120 字符足够区分「发了哪一行」。
   */
  preview?: string
}

/** payload → 一行预览（对象/数组 JSON 化，长内容截断） */
export function busPayloadPreview(payload: unknown): string {
  if (payload === undefined) return ''
  if (payload === null) return 'null'
  const type = typeof payload
  if (type === 'string') {
    const text = payload as string
    return text.length > 120 ? `${text.slice(0, 120)}…` : text
  }
  if (type === 'number' || type === 'boolean') return String(payload)
  if (type === 'function') return 'ƒ ()'
  try {
    const json = JSON.stringify(payload)
    if (!json) return String(payload)
    return json.length > 120 ? `${json.slice(0, 120)}…` : json
  } catch {
    /* 循环引用 / BigInt：JSON.stringify 会抛，退回类型名 */
    return `[${Array.isArray(payload) ? 'Array' : 'Object'}]`
  }
}

export type LowCodeBusHandler = (payload: unknown, meta: LowCodeBusMeta) => void

/** 一页最多记多少次发射历史（诊断用，别无限长） */
const TRACE_LIMIT = 50

/** 同一作用域对同一事件最多允许几个监听器（超过就提示「疑似重复注册」） */
const SOFT_LIMIT = 20

type Entry = {
  id: number
  /** 监听者作用域：block.id 或 PAGE_OWNER */
  owner: string
  name: string
  fn: LowCodeBusHandler
  once: boolean
}

/** 发射方引用（事件 / 模块代码里都是 ctx.block 的那份数据） */
export interface LowCodeBusFrom {
  id: string
  title: string
  protocolId: string
}

export interface LowCodeBus {
  /**
   * 广播一个事件，返回**同步调用了几个监听器**。
   *
   * 返回值刻意是数量而不是布尔：返回 true/false 的话，用户只能判断「有没有人听」，
   * 判断不了「是不是听的人比预期多了一个」（重复注册的典型症状）。
   */
  emit(from: LowCodeBusFrom | null, name: string, payload?: unknown, options?: { retain?: boolean }): number
  /** 注册监听；返回取消函数 */
  on(owner: string, name: string, fn: LowCodeBusHandler, once?: boolean): () => void
  /** 取消某个作用域对该事件的监听；不传名字则清空该作用域全部监听。返回取消条数 */
  off(owner: string, name?: string): number
  /** 某作用域监听了哪些事件名（面板展示「本模块已注册监听」） */
  owned(owner: string): string[]
  /** 所有监听：所有者 → 事件名清单 */
  all(): Record<string, string[]>
  /** 最近若干次发射（诊断用） */
  trace(max?: number): LowCodeBusMeta[]
  /** 清空全部监听与保留值（每次重跑初始化代码前调用，避免监听器累积） */
  reset(): void
}

/** 作用域名：模块 id 或 PAGE_OWNER */
export function busOwnerOf(block: LowCodeBlockInstance | null | undefined): string {
  return block?.id ? block.id : PAGE_OWNER
}

/**
 * 事件名的合法性检查（给面板提示用；空串表示没问题）。
 *
 * 只要求「非空」：事件名是自由字符串，限制成标识符反而不好用
 * （`order:selected` 这种带冒号的名字很常见，也更可读）。
 */
export function busEventProblem(name: string | undefined | null): string {
  const value = (name ?? '').trim()
  if (!value) return '事件名不能为空'
  if (value === '*') return '' // 通配符是合法的「监听一切」
  return ''
}

/**
 * 创建一个总线实例。
 *
 * `onError` 用来兜住监听器里的异常：一个监听器写崩了不能把广播链路一起打断
 * （否则「页面那条监听挂了 → 模块 B 再也收不到事件」，症状与配置错误一模一样）。
 */
export function createBus(options: {
  onError?: (error: unknown, meta: LowCodeBusMeta) => void
  /** 监听器过多时的提示（疑似在事件回调里反复注册） */
  onWarn?: (message: string) => void
} = {}): LowCodeBus {
  let entries: Entry[] = []
  let entrySeq = 0
  let emitSeq = 0
  /** `retain: true` 的最近一次发射：事件名 → { payload, meta, owner } */
  const retained = new Map<string, { payload: unknown; meta: LowCodeBusMeta }>()
  const history: LowCodeBusMeta[] = []

  function matches(entry: Entry, name: string): boolean {
    return entry.name === name || entry.name === '*'
  }

  function emit(
    from: LowCodeBusFrom | null,
    name: string,
    payload?: unknown,
    opts?: { retain?: boolean },
  ): number {
    const key = String(name ?? '').trim()
    if (!key) {
      options.onWarn?.('ctx.emit() 需要一个事件名，已忽略')
      return 0
    }
    const meta: LowCodeBusMeta = {
      name: key,
      from: from ? { id: from.id, title: from.title, protocolId: from.protocolId } : null,
      scope: from ? 'block' : 'page',
      at: Date.now(),
      seq: ++emitSeq,
    }
    if (opts?.retain) retained.set(key, { payload, meta })
    meta.preview = busPayloadPreview(payload)
    history.push(meta)
    if (history.length > TRACE_LIMIT) history.splice(0, history.length - TRACE_LIMIT)

    /**
     * 先切片再遍历：监听器里可能 off 掉自己 / 注册新监听，
     * 直接遍历原数组会出现「跳过一个」或「无限循环」。
     */
    const targets = entries.filter((entry) => matches(entry, key))
    let called = 0
    for (const entry of targets) {
      if (entry.once) entries = entries.filter((item) => item.id !== entry.id)
      called += 1
      try {
        entry.fn(payload, meta)
      } catch (error) {
        options.onError?.(error, meta)
      }
    }
    /**
     * 把命中数写回 meta。
     *
     * `history` / `retained` 里存的是**同一个对象引用**，所以这里补写之后，
     * 面板读到的历史记录就带上命中数了 —— 不必为它单开一个返回值通道，
     * 否则「emit 的返回值」与「历史里的条数」会出现两份数据不一致的可能。
     */
    meta.listeners = called
    return called
  }

  function on(owner: string, name: string, fn: LowCodeBusHandler, once = false): () => void {
    const key = String(name ?? '').trim()
    if (!key) {
      options.onWarn?.('ctx.on() 需要一个事件名，已忽略')
      return () => {}
    }
    if (typeof fn !== 'function') {
      options.onWarn?.(`ctx.on("${key}") 的第二个参数必须是函数，已忽略`)
      return () => {}
    }
    const same = entries.filter((entry) => entry.owner === owner && entry.name === key).length
    if (same >= SOFT_LIMIT) {
      options.onWarn?.(
        `「${owner === PAGE_OWNER ? '页面' : owner}」对事件「${key}」已注册 ${same} 个监听器，`
        + '疑似在事件回调里反复 ctx.on（点一次多一个）。请用 ctx.on 返回的函数取消，或改用 ctx.once。',
      )
    }
    const entry: Entry = { id: ++entrySeq, owner, name: key, fn, once }
    entries.push(entry)
    /**
     * 保留值：`retain: true` 的那次发射发生在注册之前时，这里立刻补一次回调。
     * 这是「页面先 emit、模块后 on」能成立的原因（见文件头第 2 条约定）。
     */
    const kept = retained.get(key)
    if (kept) {
      try {
        fn(kept.payload, kept.meta)
      } catch (error) {
        options.onError?.(error, kept.meta)
      }
      if (once) return () => {}
    }
    return () => {
      entries = entries.filter((item) => item.id !== entry.id)
    }
  }

  function off(owner: string, name?: string): number {
    const key = name == null ? '' : String(name).trim()
    const before = entries.length
    entries = entries.filter((entry) => {
      if (entry.owner !== owner) return true
      return key ? entry.name !== key : false
    })
    return before - entries.length
  }

  function owned(owner: string): string[] {
    const names: string[] = []
    for (const entry of entries) {
      if (entry.owner !== owner) continue
      if (!names.includes(entry.name)) names.push(entry.name)
    }
    return names
  }

  function all(): Record<string, string[]> {
    const output: Record<string, string[]> = {}
    for (const entry of entries) {
      const list = output[entry.owner] ?? (output[entry.owner] = [])
      if (!list.includes(entry.name)) list.push(entry.name)
    }
    return output
  }

  function trace(max = TRACE_LIMIT): LowCodeBusMeta[] {
    return history.slice(-max)
  }

  function reset(): void {
    entries = []
    retained.clear()
    history.length = 0
    emitSeq = 0
  }

  return { emit, on, off, owned, all, trace, reset }
}

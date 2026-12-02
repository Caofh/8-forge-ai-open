import { computed, reactive, ref, watch, type Ref } from 'vue'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import {
  bindingSourceId,
  blockInitCode,
  clipRawResponse,
  getByPath,
  hasBlockInitCode,
  setByPath,
  detectBusinessError,
  moduleVarBindingValue,
  normalizeQueryUrl,
  pathMissNotice,
  topLevelKeysOf,
} from '@shared/lowcode/utils'
import { blockVars as blockVarRulesSafe, isModuleVarBinding, propAliasOf } from '@shared/lowcode/vars'
import { PAGE_OWNER, createBus } from '@shared/lowcode/bus'
import type { LowCodeBusMeta } from '@shared/lowcode/bus'
import {
  blockVarRefsOf,
  buildHttpCall,
  callKeyOf,
  hasBlockVarRefs,
  pageCallsOf,
  type LowCodeCall,
} from '@shared/lowcode/request'
import type {
  LowCodeBlockInstance,
  LowCodeDataSource,
  LowCodeDataSourceResult,
  LowCodePage,
  LowCodeRequestOverride,
} from '@shared/lowcode/types'

/**
 * 低代码页面的运行时状态：数据源解析结果 + 属性绑定求值 + 页面初始化注入。
 *
 * 单独抽 composable 而不是塞进 `LowCodePanel`，是因为「画布」「属性面板」
 * 「模块库里点一下预览」都要问同一句「这个属性现在到底显示什么」——
 * 一份结果表 + 一个求值函数，三处共用。
 *
 * 解耦的关键是 `resolved` 这张表：
 *   dataSourceId → { ok, data, error }
 * 模块属性只知道「我绑定到 sourceId 的 xxx 路径」，不认识 http / base 的区别。
 * 于是右侧面板里换数据源，画布完全不用改。
 *
 * 另一个关键是 `injected`（初始化注入的主数据）：
 * 页面打开时按 `initActions` 把接口结果 / 常量写到某个 key 上，之后所有
 * 「基座」取值都读 `page.baseData` + `injected` 的合并结果。
 * 注入结果**不落盘**（它是运行时数据），`page.baseData` 始终是用户自己写的底稿，
 * 这样刷新页面不会把接口返回的几万条数据写进页面 JSON。
 */
export interface LowCodeResolvedSource extends LowCodeDataSourceResult {
  /** 结果表的键：无参数覆盖时等于 `sourceId`，有覆盖时是 `sourceId::指纹` */
  key: string
  sourceId: string
  /** 这次结果对应的调用覆盖（回显用） */
  request?: LowCodeRequestOverride
  loading: boolean
  updatedAt: number
}

/** 深合并：两个对象逐层合并，数组 / 标量由后者覆盖 */
function mergeDeep(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const existing = output[key]
    if (
      value && typeof value === 'object' && !Array.isArray(value)
      && existing && typeof existing === 'object' && !Array.isArray(existing)
    ) {
      output[key] = mergeDeep(existing as Record<string, unknown>, value as Record<string, unknown>)
      continue
    }
    output[key] = value
  }
  return output
}

/**
 * 浏览器预览时的数据源兜底（仅在没有 Electron IPC 时用到）。
 *
 * 正式运行一律走主进程（避开 CORS、能带自签证书）。
 * 这个分支只为「改样式时不想启整个 Electron」服务：能直连的接口照样出数据。
 *
 * 参数合并、插值、拼 query 全部复用 `shared/lowcode/request`，
 * 保证「浏览器里看到的地址」与「主进程发出去的地址」是同一个。
 */
async function fetchInBrowser(
  source: Extract<LowCodeDataSource, { kind: 'http' }>,
  request?: LowCodeRequestOverride,
  scope?: Record<string, unknown>,
  blockVars?: Record<string, unknown>,
): Promise<LowCodeDataSourceResult> {
  const startedAt = Date.now()
  const rawUrl = source.url?.trim()
  if (!rawUrl) return { ok: false, error: '接口地址为空', durationMs: 0 }
  // 与主进程同一个组装入口，否则「浏览器里能看、装到 app 里又不行」
  const call = buildHttpCall(source, request, scope, blockVars)
  // 提示要基于原始地址判断：buildHttpCall 已经纠正过参数区里的多余 `?`
  const rawFixed = rawUrl.includes('?') && rawUrl.slice(rawUrl.indexOf('?') + 1).includes('?')
  const normalized = normalizeQueryUrl(call.url)
  try {
    const init: RequestInit = {
      method: call.method,
      headers: { ...call.headers },
    }
    if (init.method !== 'GET' && init.method !== 'DELETE' && call.body.trim()) {
      init.body = call.body
    }
    const res = await fetch(normalized.url, init)
    const raw = await res.text().catch(() => '')
    const notice = rawFixed || normalized.fixed
      ? '地址里有两个「?」，已自动把第二个改成「&」'
      : undefined
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ...clipRawResponse(raw),
        error: `HTTP ${res.status}${raw ? `：${raw.slice(0, 200)}` : ''}`,
        notice,
        durationMs: Date.now() - startedAt,
      }
    }
    let parsed: unknown = raw
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = raw
    }
    const businessError = detectBusinessError(parsed)
    if (businessError) {
      return {
        ok: false,
        status: res.status,
        ...clipRawResponse(raw),
        error: businessError,
        notice,
        durationMs: Date.now() - startedAt,
      }
    }
    return {
      ok: true,
      status: res.status,
      ...clipRawResponse(raw),
      data: getByPath(parsed, source.path),
      topKeys: topLevelKeysOf(parsed),
      notice,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    }
  }
}

/** 初始化代码里 `ctx.toast()` 的落地实现（编辑器里弹应用内 toast，产物里弹页面 toast） */
export interface LowCodePageOptions {
  notify?: (message: string, level?: 'success' | 'info' | 'error') => void
}

export function useLowCodePage(page: Ref<LowCodePage | null>, options: LowCodePageOptions = {}) {
  /** 数据源解析结果表 */
  const resolved = reactive<Record<string, LowCodeResolvedSource>>({})
  /**
   * 页面内事件总线（模块 ↔ 模块 / 模块 ↔ 页面）。
   *
   * 与产物运行时（dynamic-runtime 的 busEmit / busOn）是同一套语义的两份实现：
   * 那边是 String.raw 模板里的纯 ES5，不能 import；这边直接复用
   * `shared/lowcode/bus.ts`。
   *
   * 编辑器里也必须真的跑总线，否则用户在代码里写 `ctx.on(...)` 会立刻报
   * 「ctx.on is not a function」，而产物里明明是好的 —— 这种「只有编辑器报错」
   * 的差异最难解释。反过来也一样：编辑器里能 emit 出去、能收到，用户改代码时
   * 才能立刻看到副作用。
   *
   * 生命周期：每次「重跑初始化代码」前整体 reset（见 applyBlockInitCode），
   * 与产物「启动时算一遍」对齐 —— 否则同一段 ctx.on 会被注册两次、三次，
   * 一次 emit 触发多遍回调，表现为「点的是一次，效果翻倍」。
   */
  const bus = createBus({
    onError: (error, meta) => {
      console.error(`[lowcode:bus] 事件「${meta.name}」的监听器执行出错`, error)
    },
    onWarn: (message) => console.warn('[lowcode:bus]', message),
  })
  /**
   * 「谁在听哪些事件」—— 每次重跑代码后同步一份快照。
   *
   * 面板要显示「本模块已注册监听」，但 bus 本身不是响应式的（它是纯逻辑，
   * 和产物那份实现同形）。所以每轮跑完把 `bus.all()` 抄进这个 ref。
   *
   * 这个清单解决的是总线最典型的排查问题：事件没反应时，用户分不清
   * 「emit 的名字打错」「on 没跑」「on 注册在别的模块上」。看一眼就知道。
   */
  const busListeners = ref<Record<string, string[]>>({})
  /** 最近若干次发射（控制台 / 面板诊断用） */
  const busTrace = ref<LowCodeBusMeta[]>([])
  /**
   * 模块代码跑的时候 base 是「每层拷贝出来的新对象」，而总线监听器闭包里
   * 捕获的是**注册那一刻**的 base —— 这不影响读（值一样），
   * 但为了让监听器里 `ctx.set` 写回真正在用的那一层，ctx 上的 set 都直接
   * 用当次传入的 base 生成，不做缓存。
   */
  /** 正在解析的数据源 id 集合 */
  const loadingIds = ref<string[]>([])
  /** 初始化动作注入的主数据（运行时，不落盘） */
  const injected = ref<Record<string, unknown>>({})
  /**
   * 初始化代码跑完之后的基座（运行时，不落盘）。
   *
   * 为什么要单独存一份、而不是让代码直接改 `page.baseData`：
   * 初始化代码是「每次打开页面时跑一遍的运行时逻辑」，它算出来的值（比如
   * 从 localStorage 里还原的上次筛选条件）不该被写回页面 JSON —— 否则用户
   * 一刷新就多出一堆自己没写过的字段，`baseData` 也会越滚越大。
   *
   * 取 `null` 表示「这段代码没跑 / 跑之前就是底稿」，`baseSnapshot` 直接读底稿。
   */
  const initCodeBase = ref<Record<string, unknown> | null>(null)
  /**
   * 「初始化代码在异步回调里又写了基座」的计数器。
   *
   * `ctx.fetch(...).then(() => ctx.set('x', v))` 里那次 `set` 改的是普通对象
   * （见 `baseSnapshot` 的注释），Vue 不知道它变了。每次异步写成功就 +1，
   * `baseSnapshot` 依赖它 → 重新求值 → 画布跟着更新。
   *
   * 为什么不用 Proxy 包一层 base：那段 base 会被用户代码到处传（塞进数组、
   * 闭包里捕获），包成响应式代理后「代码里改一下就整页重算」会变成常态，
   * 一段循环里 `ctx.page.list.push(...)` 能触发上百次重绘。这个计数器的语义
   * 是「取数回来了，该重算了」，粒度正好是一次请求。
   */
  const asyncWriteTick = ref(0)
  /** 初始化代码最近一次的报错（面板上原样展示，便于定位是哪一行挂了） */
  const initCodeError = ref('')
  /**
   * 模块初始化代码最近一次的报错：blockId → 错误信息。
   *
   * 与页面级 `initCodeError` 同一套处理方式（不弹 toast，只常驻展示），
   * 但必须**按模块分开记** —— 一个模块的代码写挂了，不该在别的模块面板上显示。
   */
  const blockInitErrors = ref<Record<string, string>>({})
  /**
   * 模块初始化代码跑完之后的那一层基座（运行时，不落盘）。
   *
   * 为什么和页面级那层分开存：两层是「先整页、再逐个模块」的先后关系，
   * 合成一个字段就再也说不清「这一行是页面代码写的还是模块代码写的」；
   * 分开存以后 `baseSnapshot` 的合并顺序（页面 → 模块 → 初始化注入）也就一目了然。
   *
   * `null` 表示这一层还没跑过 / 没有任何模块配代码，此时直接跳过。
   */
  const blockInitBase = ref<Record<string, unknown> | null>(null)
  /**
   * 模块初始化代码通过 `ctx.var(name, value)` 写进「本模块命名空间」的变量。
   *
   * 编辑器里不执行事件，所以这些值不会像产物那样被形参注入；但它必须被记下来：
   *  - 面板要能列出「这段代码注入了哪些变量」，否则用户只能去控制台核对；
   *  - 更重要的是**不能报错** —— 用户写了 `ctx.var(...)`，产物里能用、
   *    编辑器里却抛 TypeError，会让人以为是编辑器不支持这个写法。
   *
   * 每次跑代码前整体清空：与产物一致，「每次启动重新算一遍」。
   */
  const blockInitVars = ref<Record<string, Record<string, unknown>>>({})
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 本轮刷新的起点时刻。
   *
   * 轮询判断「到点没有」要有一个基准：结果表里还没有某条调用的结果时
   * （首屏请求进行中）用它，而不是 0 —— 用 0 会把「还没取过」算成
   * 「很久以前取过」，于是首屏那次还没回来又被重复请求一次。
   */
  let refreshedAt = Date.now()

  /**
   * 模块属性覆盖：blockId → { 属性名: 值 }。
   *
   * 与产物的 `PROP_OVERRIDES` 同一语义：代码里 `ctx.setProp('text', 'x')` 写进来的
   * 值，优先级高于字面量 / 基座 / 接口数据，且只影响这一个模块。
   *
   * 编辑器里也必须支持：否则用户在代码里写了 `ctx.setProp(...)`，产物里界面上会变、
   * 编辑器画布上却不变 —— 这种「只有产物对」的差异最难解释。
   */
  const propOverrides = ref<Record<string, Record<string, unknown>>>({})

  /** 页面基座的实际内容 = 页面级初始化代码结果 + 模块级初始化代码结果 + 初始化注入。
   *
   * 三层合并顺序就是执行顺序：先整页代码铺一层，再各模块代码在这一层上继续写，
   * 最后才是初始化动作（接口数据）覆盖其中几个 key。
   *
   * 为什么要依赖 `asyncWriteTick`：
   *  初始化代码里 `ctx.fetch(...).then(() => ctx.set('x', v))` 这种写法，
   *  写进去的是一个**普通对象**（`runPageInitCode` 里那份 base 的拷贝），不是
   *  响应式代理 —— 那是刻意为之（代码里改的只活在运行时，不污染用户写的 baseData）。
   *  同步执行的 set 能生效，是因为紧接着 `initCodeBase.value = pageCode.base` 这次
   *  赋值本身触发了求值；而 fetch 的回调发生在那一轮**之后**，只改普通对象没人知道。
   *  症状是「编辑器里代码明明 fetch 了、也 log 出数据了，画布却还是空的」，
   *  而产物里正常（那边 ctx.set 会 markDirty）。所以异步写入后手动撞一下这个 tick。
   */
  const baseSnapshot = computed<Record<string, unknown>>(() => {
    void asyncWriteTick.value
    return mergeDeep(
      mergeDeep(initCodeBase.value ?? page.value?.baseData ?? {}, blockInitBase.value ?? {}),
      injected.value,
    )
  })

  /**
   * `ctx.fetch(sourceId, request)` —— 初始化代码里「按新参数取一次数」。
   *
   * 为什么初始化代码里也要给：
   *  这段代码最典型的用途是「先把请求参数算出来」，而参数算出来之后常常紧接着
   *  就要按它取一次数（从 URL / localStorage 里拿到 id，再取那条详情）。
   *  不给 fetch 时，用户只能「写一段代码算参数」+「再去面板里配一条指向同一接口的
   *  初始化动作」—— 同一件事配两处，改了一个忘另一个，而且中间那次请求的参数
   *  只能靠 `{{插值}}` 兜，写不了「拿到之后再换一组参数取第二次」。
   *
   * 语义与事件里那一份完全一致（同一个 `resolveCall`、同一张结果表）：
   *  - 返回 Promise，`.then` 拿到的是接口「取值路径」之后的结果；
   *  - 失败 reject，`catch` 里能拿到「数据源不存在 / HTTP 500 / 业务错误」原文；
   *  - **结果写进结果表并触发重绘** —— 所以「代码里取一次，绑定同一接口的模块跟着变」；
   *  - 它是异步的：初始化代码不会等它，本轮的属性求值仍按这一刻的基座走，
   *    结果回来之后再重绘一次。与产物运行时（dynamic-runtime 的 refetch）同一规则，
   *    否则会出现「编辑器里点一下有数据、导出后没有」这种最难解释的偏差。
   */
  function fetchSource(
    sourceId: string,
    request?: LowCodeRequestOverride,
    blockId?: string,
  ): Promise<unknown> {
    const id = String(sourceId ?? '').trim()
    if (!id) {
      return Promise.reject(new Error('ctx.fetch 需要一个数据源 id（「数据源」里那个接口的 id）'))
    }
    const source = (page.value?.dataSources ?? []).find((item) => item.id === id)
    if (!source) return Promise.reject(new Error(`数据源不存在：${id}`))
    const key = callKeyOf(id, request, blockId)
    const task = resolveCall({ key, sourceId: id, request, blockId }, source).then(() => {
      const result = resolved[key]
      if (!result?.ok) return Promise.reject(new Error(result?.error || '请求失败'))
      /**
       * 结果回来了，`.then` 里的 `ctx.set` / `ctx.page.x = v` 马上就会跑。
       *
       * 那些写入改的是普通对象（不是响应式），Vue 不知道它变了，必须手动撞一下 tick。
       * 用 `setTimeout(..., 0)` 而不是直接 `+= 1`：`.` 后面的用户回调是**微任务**，
       * 会跑在所有微任务之后才有机会执行；这里如果直接加，画布会在「用户回调还没写」
       * 的时候重算一次，看到的是旧值 —— 表现为「数据回来了，但界面没变」，
       * 而且只要用户点了别的东西它又对上了，看起来像随机丢更新。
       * 定时器是宏任务，排在整条 promise 链之后，这时该写的都写完了。
       */
      setTimeout(() => {
        asyncWriteTick.value += 1
      }, 0)
      return result.data
    })
    /**
     * 用户没写 `.catch` 时，别让一次普通的网络失败变成 unhandledrejection
     * （Electron 会因此在控制台里连报一串红字，看着像框架挂了）。
     * 这里挂一个空处理：用户自己的 `.catch` 照旧能收到那次 rejection。
     */
    void task.catch(() => {})
    return task
  }

  /**
   * 执行页面的「初始化代码」。
   *
   * 位置很关键：它是**整页最先跑的一段 JS** —— 在接口请求、初始化注入、
   * 属性求值、模块事件之前。所以它拿到的是「用户底稿」这份基座，
   * 写进去的东西后面所有环节都能读到（包括接口参数里的 `{{xxx}}` 插值）。
   *
   * 与产物运行时（`RUNTIME_SCRIPT` 的 runInitCode）规则一致：
   *  - 代码体用 `new Function` 包一层，`this` 是这次传入的基座副本；
   *  - `ctx.page` 就是这份基座，改它就是改基座；`ctx.set(key, value)` 支持 `a.b` 写法；
   *  - 出错**不阻断页面**：初始化代码挂掉不应该让整张画布白屏，只记下错误。
   * 返回值就是这次代码跑完后的基座快照（没配代码时原样返回底稿）。
   */
  function runPageInitCode(): { base: Record<string, unknown>; error: string } {
    const current = page.value
    /**
     * 事件总线整体清空。
     *
     * 时机放在这里而不是 applyBlockInitCode：这一段是**每一轮执行的起点**
     * （页面代码 → 模块代码 → 请求 → 渲染），所有调用链都会先经过它。
     *
     * 必须清的理由：监听器是「启动时注册一遍」的东西，而代码每改一个字就会
     * 重跑一轮 —— 不清就会累积，同一段 ctx.on 被注册两次，一次 emit 回调两遍，
     * 表现为「点了 1 次、效果翻倍」，而且把代码改回原样也不会恢复
     * （旧监听器还挂在数组里）。产物只在启动时注册一次，编辑器必须同规则。
     */
    bus.reset()
    /** 每次都从底稿复制一份：代码里的改动只活在运行时，不污染用户写的 baseData */
    const base: Record<string, unknown> = JSON.parse(
      JSON.stringify(current?.baseData ?? {}),
    ) as Record<string, unknown>
    const code = typeof current?.initCode === 'string' ? current.initCode : ''
    if (!code.trim()) return { base, error: '' }

    const ctx = {
      /** 页面基座（可读可写；写它就等于改基座） */
      page: base,
      base,
      /** 快捷写入：支持 `a.b` 这类嵌套路径 */
      set: (key: string, value: unknown) => setByPath(base, key, value),
      /** 快捷读取：支持 `a.b` 这类嵌套路径 */
      get: (key: string) => getByPath(base, key),
      /**
       * 重绘整页。
       *
       * 编辑器里没有「脏标记」这一步（改响应式数据本来就会重绘），这个方法
       * 保证用户在代码里写的 ctx.refresh() 不会报错，且语义与产物一致：
       * 用于「原地改了数组 / 深层对象」之后强制刷新一次。
       */
      refresh: () => {
        for (const key of Object.keys(propOverrides.value)) {
          propOverrides.value[key] = { ...propOverrides.value[key] }
        }
      },
      /** 上一次的筛选条件这类「页面状态」统一走这里，免得每个页面自己拼 key */
      storage: {
        get: (key: string, fallback: unknown = null) => {
          try {
            const raw = localStorage.getItem(key)
            return raw == null ? fallback : JSON.parse(raw)
          } catch {
            return fallback
          }
        },
        set: (key: string, value: unknown) => {
          try {
            localStorage.setItem(key, JSON.stringify(value))
          } catch {
            /* 隐私模式 / 超配额：不该让初始化代码因此炸掉 */
          }
        },
      },
      log: (...args: unknown[]) => console.log('[lowcode:init]', ...args),
      warn: (...args: unknown[]) => console.warn('[lowcode:init]', ...args),
      error: (...args: unknown[]) => console.error('[lowcode:init]', ...args),
      toast: (message: unknown) => options.notify?.(String(message ?? ''), 'info'),
      now: () => new Date(),
      /**
       * 按新参数再取一次数（详见上面 fetchSource 的注释）。
       *
       * 页面级没有 blockId：`{{@变量}}` 取不到值（与「页面级没有本模块变量」一致），
       * 调用键也不带模块指纹 —— 与页面级初始化动作 / 全局变量同一档。
       */
      fetch: (sourceId: string, request?: LowCodeRequestOverride) =>
        fetchSource(sourceId, request),
      /**
       * 模块间通信（页面级）。
       *
       * 页面代码是**最先跑**的一段，所以它能做到模块做不到的事：先把监听挂好，
       * 等模块里 emit 上来。反过来「页面 emit、模块 on」会漏 —— 模块代码还没跑，
       * 那种情况要么改用 `{ retain: true }`，要么把监听写在模块初始化代码里。
       */
      emit: (name: string, payload?: unknown, opts?: { retain?: boolean }) =>
        bus.emit(null, name, payload, opts),
      on: (name: string, fn: (payload: unknown, meta: unknown) => void) =>
        bus.on(PAGE_OWNER, name, fn as never),
      once: (name: string, fn: (payload: unknown, meta: unknown) => void) =>
        bus.on(PAGE_OWNER, name, fn as never, true),
      off: (name?: string) => bus.off(PAGE_OWNER, name),
      listeners: () => bus.owned(PAGE_OWNER),
    }

    try {
      /**
       * 用 `new Function` 而不是 Vue 模板 / 表达式：用户写的是**程序**（if / for /
       * try-catch / 提前 return），表达式求值满足不了。CSP 已在 index.html 里
       * 放开 'unsafe-eval'（见那里的注释）。
       *
       * 形参里给 `ctx` / `page`：`page` 是「直接把基座当全局对象写」的便捷形式，
       * 与模块事件里的 `ctx.page` 语义一致，两处不用记两种写法。
       */
      const fn = new Function('ctx', 'page', code) as (
        ctx: unknown,
        page: Record<string, unknown>,
      ) => unknown
      fn.call(base, ctx, base)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[lowcode:init] 初始化代码执行出错', error)
      /**
       * 这里不弹 toast：报错会写进 `initCodeError`，由属性面板常驻展示
       * （用户改代码时每失焦一次就弹一次错，会很吵）。
       * 只有用户主动点「立即执行」时才由面板弹一次。
       */
      return { base, error: message }
    }
    return { base, error: '' }
  }

  /**
   * 执行某个模块的「模块初始化代码」。
   *
   * 语义与页面级完全一致（同一套 ctx、同一套 `new Function('ctx', 'page', code)`），
   * 差别只有两点：
   *  1. **时机**：它是这个模块所有逻辑里最先跑的一段 —— 早于这个模块的取数绑定、
   *     属性求值、事件绑定；在编辑器里由 `applyBlockInitCode` 在渲染前统一跑一遍。
   *  2. **落点**：写回去的基座会叠在页面级结果之上（见 `baseSnapshot`），
   *     所以模块代码能读到页面代码写过的东西，后跑的模块也能读到先跑的模块写的东西。
   *
   * 出错**不阻断渲染**：模块代码写崩只让这个模块记下错误，画布照常显示。
   */
  function runBlockInitCode(
    block: LowCodeBlockInstance,
    base: Record<string, unknown>,
  ): { base: Record<string, unknown>; error: string } {
    const code = blockInitCode(block)
    if (!code.trim()) return { base, error: '' }

    const ctx = {
      /** 页面基座（可读可写；此时已经是「页面代码 + 前面的模块代码」那一层） */
      page: base,
      base,
      set: (key: string, value: unknown) => setByPath(base, key, value),
      get: (key: string) => getByPath(base, key),
      storage: {
        get: (key: string, fallback: unknown = null) => {
          try {
            const raw = localStorage.getItem(key)
            return raw == null ? fallback : JSON.parse(raw)
          } catch {
            return fallback
          }
        },
        set: (key: string, value: unknown) => {
          try {
            localStorage.setItem(key, JSON.stringify(value))
          } catch {
            /* 隐私模式 / 超配额：不该让模块初始化代码因此炸掉 */
          }
        },
      },
      /** 当前模块的实例（只读用途：拿 id / 备注名做日志或埋点） */
      block: {
        id: block.id,
        title: block.title ?? '',
        protocolId: block.protocolId ?? '',
      },
      /**
       * 读本模块变量：属性上配的全局变量 + 上面 `ctx.var()` 刚写进来的。
       *
       * 与事件里直接写变量名读的是**同一份**（`blockVarValues`），差别只是
       * 不用提前知道名字集合 —— 初始化代码里「按名字动态取一个变量」才写得出来。
       * 取不到时给 fallback（不给就是 undefined），不做类型猜测。
       */
      getVar: (name: string, fallback?: unknown) => {
        const key = String(name ?? '').trim()
        if (!key) return fallback
        const vars = blockVarValues(block.id)
        return key in vars && vars[key] !== undefined ? vars[key] : fallback
      },
      /**
       * 只改**本模块**的属性值：`ctx.setProp('sub', '新标题')`。
       *
       * 与 ctx.set 的分工：ctx.set 改页面共享基座（别的模块读同一个 key 也变），
       * 这个只改本模块的显示值。改完画布立刻重绘（propOverrides 是响应式的），
       * 与产物运行时同一语义。
       *
       * 名字既可以是属性 key（sub），也可以是该属性上配的全局变量名（titleMain）：
       * 属性面板上用户看到的是变量名，照着它写是很自然的动作，两种都要认。
       */
      setProp: (key: string, value: unknown) => {
        const name = String(key ?? '').trim()
        if (!name) return value
        const box = propOverrides.value[block.id] ?? (propOverrides.value[block.id] = {})
        if (!(name in (block.props ?? {}))) {
          const target = propAliasOf(block)[name]
          if (!target) {
            console.warn(
              `[lowcode:init] ctx.setProp("${name}") 不是这个模块的属性名，已忽略。可用：`
              + `${Object.keys(block.props ?? {}).join(' / ')}`,
            )
            return value
          }
          box[target] = value
          return value
        }
        box[name] = value
        return value
      },
      /**
       * 重绘本模块。
       *
       * 编辑器里画布本来就跟着响应式数据走，这个方法主要是「换个数组引用让
       * Vue 感知到原地修改」：用户写了 page.items.push(x) 之后调它即可。
       * 没有它的话，用户照产物的写法调 ctx.refresh() 会直接报错。
       */
      refresh: () => {
        const box = propOverrides.value[block.id]
        /* 用新对象替换旧对象，触发依赖 propOverrides 的渲染重新求值 */
        propOverrides.value[block.id] = box ? { ...box } : {}
      },
      /**
       * 往「本模块命名空间」写一个变量：`ctx.var('shape', [...])`。
       *
       * 编辑器里不跑事件，所以它写进去的值不会立刻有人读；但必须支持：
       * 用户在代码里写了这个调用，编辑器执行时跑不通就会报错，
       * 而产物里是好的 —— 这种「只有编辑器报错」的差异最难解释。
       *
       * 返回值就是传进来的 value，方便一行两用（先写变量、同时接着用）。
       */
      var: (name: string, value: unknown) => {
        const key = String(name ?? '').trim()
        if (key) {
          const box = blockInitVars.value[block.id] ?? (blockInitVars.value[block.id] = {})
          box[key] = value
        }
        return value
      },
      /**
       * 模块间通信：在模块初始化代码里注册监听。
       *
       * 这是「跨模块」最稳的注册位置 —— 模块代码在页面代码之后、任何事件之前跑，
       * 所以它既能收到别的模块 emit 的事件，也不会像「写在事件里」那样
       * 点一次多注册一个。
       */
      emit: (name: string, payload?: unknown, opts?: { retain?: boolean }) =>
        bus.emit(
          { id: block.id, title: block.title ?? '', protocolId: block.protocolId ?? '' },
          name,
          payload,
          opts,
        ),
      on: (name: string, fn: (payload: unknown, meta: unknown) => void) =>
        bus.on(block.id, name, fn as never),
      once: (name: string, fn: (payload: unknown, meta: unknown) => void) =>
        bus.on(block.id, name, fn as never, true),
      off: (name?: string) => bus.off(block.id, name),
      listeners: () => bus.owned(block.id),
      log: (...args: unknown[]) => console.log(`[lowcode:init:${block.id}]`, ...args),
      warn: (...args: unknown[]) => console.warn(`[lowcode:init:${block.id}]`, ...args),
      error: (...args: unknown[]) => console.error(`[lowcode:init:${block.id}]`, ...args),
      toast: (message: unknown) => options.notify?.(String(message ?? ''), 'info'),
      now: () => new Date(),
      /**
       * 按新参数再取一次数（详见 fetchSource 的注释）。
       *
       * 带 blockId：参数里的 `{{@变量}}` 会按**本模块**命名空间取值
       * （此时 `ctx.var()` 刚写进去的变量就已经能用了，前提是写在这行之前）。
       */
      fetch: (sourceId: string, request?: LowCodeRequestOverride) =>
        fetchSource(sourceId, request, block.id),
    }

    try {
      const fn = new Function('ctx', 'page', code) as (
        ctx: unknown,
        page: Record<string, unknown>,
      ) => unknown
      fn.call(base, ctx, base)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[lowcode:init] 模块 ${block.id} 的初始化代码执行出错`, error)
      return { base, error: message }
    }
    return { base, error: '' }
  }

  /**
   * 按页面顺序把所有模块的初始化代码跑一遍。
   *
   * 顺序是「按 blocks 数组」而不是并行：模块代码之间可能互相依赖
   * （A 算出一个 id、B 拿它去查），并行跑的结果取决于谁先完成，不可预期。
   * 与初始化动作同一条思路：同一份基座上顺序叠加。
   */
  function runAllBlockInitCode(startBase: Record<string, unknown>): {
    base: Record<string, unknown>
    errors: Record<string, string>
  } {
    let base = startBase
    const errors: Record<string, string> = {}
    /** 每次重跑都重新收集：与产物一致，「启动时算一遍」，不累积上一轮的值 */
    blockInitVars.value = {}
    for (const block of page.value?.blocks ?? []) {
      if (!hasBlockInitCode(block)) continue
      const result = runBlockInitCode(block, base)
      base = result.base
      if (result.error) errors[block.id] = result.error
    }
    return { base, errors }
  }

  /**
   * 跑一次模块初始化代码并把结果落在运行时状态上。
   *
   * 入参是「页面级代码跑完后的基座」—— 直接传 `runPageInitCode` 的结果，
   * 保证两条链路始终是「先整页、再模块」，而不是各跑各的。
   *
   * 传进来之后先**深拷贝一份**再交给模块代码改：模块代码是「在上一层基座上继续写」，
   * 但它不该顺手把页面代码那一层（`initCodeBase`）也改掉 —— 两份状态分开存，
   * 出问题时才说得清某个值是页面代码写的还是模块代码写的。
   */
  function applyBlockInitCode(startBase: Record<string, unknown>): void {
    /**
     * 先把上一轮的属性覆盖清空。
     *
     * 与 `blockInitVars` 同一条规则：每次重跑都是「重新算一遍」，不累积上一轮。
     * 不清的话，用户删掉代码里的 ctx.setProp 之后，画布上那个值会一直停在旧值上
     * —— 因为没有任何路径会把它擦掉，看起来像「代码改了没生效」。
     */
    propOverrides.value = {}
    if (!(page.value?.blocks ?? []).some((block) => hasBlockInitCode(block))) {
      blockInitBase.value = null
      blockInitErrors.value = {}
      blockInitVars.value = {}
      /**
       * 这里也必须同步一次监听快照。
       *
       * 页面代码同样能 `ctx.on`（「不属于任何小模块的整页逻辑」就该写在那里），
       * 而这条分支是「一个模块都没配初始化代码」——最容易出现的恰好就是这种页面。
       * 漏了这一行，页面设置里的「谁在听哪些事件」永远是空的，用户会以为自己
       * 的 ctx.on 没生效。
       */
      syncBusSnapshot()
      return
    }
    const seeded = JSON.parse(JSON.stringify(startBase ?? {})) as Record<string, unknown>
    const result = runAllBlockInitCode(seeded)
    blockInitBase.value = result.base
    blockInitErrors.value = result.errors
    /**
     * 代码都跑完了，把「谁在听什么」抄一份给面板。
     *
     * 放在这里（而不是每条 on 里回调）是因为：一轮跑完才有完整清单 ——
     * 页面代码的 on 与各模块代码的 on 是先后注册的，中途快照只会看到一半。
     */
    syncBusSnapshot()
  }

  /** 把总线的监听清单 / 最近发射抄进响应式状态（面板据此显示） */
  function syncBusSnapshot(): void {
    busListeners.value = bus.all()
    busTrace.value = bus.trace()
  }

  function markLoading(key: string, loading: boolean) {
    const set = new Set(loadingIds.value)
    if (loading) set.add(key)
    else set.delete(key)
    loadingIds.value = [...set]
  }

  /**
   * 每条调用**发出那一刻**看到的模块变量快照（key → 指纹）。
   *
   * 与产物运行时的 SENT_VARS 同一用途：`{{@变量}}` 的值常常来自另一条接口的
   * 结果，首屏发请求时它还没回来，带出去的是空参数。等数据回来，靠「现在的
   * 变量指纹 vs 发出时那份」判断这条调用是否需要补一次，而不是无脑重发全部。
   */
  const sentVars = new Map<string, string>()

  /**
   * 一个模块命名空间里的变量当前值 —— `{{@name}}` 插值的取值来源。
   *
   * 与产物运行时（dynamic-runtime 的 publishVars）同一份构成：
   *  1. 属性上配的变量（数据源 + 路径 + 字段映射，值来自 resolved 表或基座）；
   *  2. 模块初始化代码里 `ctx.var()` 写的（命令式优先，覆盖同名属性变量）。
   *
   * 编辑器必须自己算一份带上去：主进程不持有页面上下文，
   * 「属性变量」这种东西（由接口结果派生）它算不出来。
   *
   * 拿不到结果时给 `undefined`，插值会落成空串 —— 与「变量还没算出来」一致，
   * 不要在这里替用户猜一个值。
   */
  function blockVarValues(blockId: string | undefined): Record<string, unknown> {
    if (!blockId) return {}
    const block = (page.value?.blocks ?? []).find((item) => item.id === blockId)
    if (!block) return {}
    const output: Record<string, unknown> = {}
    for (const item of blockVarRulesSafe(block)) {
      if (!item.sourceId) {
        output[item.name] = getByPath(baseSnapshot.value, item.path)
        continue
      }
      const result = resolved[callKeyOf(item.sourceId, item.request, block.id)]
      output[item.name] = result ? getByPath(result.data, item.path) : undefined
    }
    /** 代码写的覆盖同名的属性变量（与产物 setVar 的「命令式优先」同规则） */
    const manual = blockInitVars.value[block.id]
    if (manual) {
      for (const [name, value] of Object.entries(manual)) output[name] = value
    }
    return output
  }

  /**
   * 解析一次调用。
   *
   * `call.request` 是这条绑定自己的参数覆盖；不给就是「按接口定义的默认值调一次」
   * （初始化动作、全局变量、老页面都走这一档，行为与改造前一致）。
   *
   * 结果写进 `resolved[call.key]` 而不是 `resolved[sourceId]`：
   * 同一个接口配了两套参数时，两份结果必须共存，否则「列表 A 的数据把列表 B 的盖掉」。
   */
  async function resolveCall(call: LowCodeCall, source: LowCodeDataSource): Promise<void> {
    const key = call.key || source.id
    if (source.kind === 'base') {
      const value = getByPath(baseSnapshot.value, source.path)
      resolved[key] = {
        key,
        sourceId: source.id,
        ok: true,
        data: value,
        // 基座也有「路径写错」：用户在基座源里填了 `main-data`，而基座里只有
        // `titleMain`，取到的是 undefined。不给提示的话，画布上只是空白，
        // 用户会以为是模块绑定错了，实际上要改的是数据源的路径。
        notice: pathMissNotice(value, source.path, baseSnapshot.value, 'base'),
        durationMs: 0,
        loading: false,
        updatedAt: Date.now(),
      }
      return
    }
    markLoading(key, true)
    const scope = JSON.parse(JSON.stringify(baseSnapshot.value)) as Record<string, unknown>
    const request = call.request ? (JSON.parse(JSON.stringify(call.request)) as LowCodeRequestOverride) : undefined
    /**
     * 本模块变量（`{{@name}}` 的来源）。
     *
     * 只有模块绑定才有 `blockId`；初始化动作 / 全局变量这类调用没有，
     * 于是它们在参数里写 `{{@x}}` 一律取到空串 —— 与「页面级不存在本模块变量」
     * 这件事一致，也避免用户误以为那里能读到某个模块的私有值。
     */
    const blockVars = call.blockId ? blockVarValues(call.blockId) : undefined
    /** 记下这一刻的变量快照：数据回来后据此判断这条调用是否需要补一次 */
    if (call.blockId) sentVars.set(key, snapshotBlockVars(call))
    try {
      if (!isIpcAvailable()) {
        // 浏览器里直接看 vite 预览（没有 Electron IPC）时：
        // 主进程代发请求的能力不存在，这里用渲染层 fetch 兜一下，
        // 能连通的接口照样能看效果，连不通就显示错误 —— 不影响正式环境。
        resolved[key] = {
          key,
          sourceId: source.id,
          request,
          ...(await fetchInBrowser(source, request, scope, blockVars)),
          loading: false,
          updatedAt: Date.now(),
        }
        return
      }
      // baseData / dataSource 都是响应式对象，走 IPC 前转成 plain JSON（见 LowCodePanel.toPlainPage）
      const result = await bridge.lowcode.resolveDataSource(
        JSON.parse(JSON.stringify(source)) as LowCodeDataSource,
        scope,
        request,
        undefined,
        blockVars ? (JSON.parse(JSON.stringify(blockVars)) as Record<string, unknown>) : undefined,
        call.blockId,
      )
      resolved[key] = {
        ...result,
        key,
        sourceId: source.id,
        request,
        loading: false,
        updatedAt: Date.now(),
      }
    } catch (error) {
      resolved[key] = {
        key,
        sourceId: source.id,
        request,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
        loading: false,
        updatedAt: Date.now(),
      }
    } finally {
      markLoading(key, false)
    }
  }

  /** 按数据源解析一次「不带参数覆盖」的调用（兼容旧调用点 / 基座源） */
  async function resolveOne(source: LowCodeDataSource): Promise<void> {
    if (!source?.id) return
    await resolveCall({ key: source.id, sourceId: source.id }, source)
  }

  /**
   * 「试跑」：用接口定义上那组调试参数单独打一次，**不写进结果表**。
   *
   * 不写结果表是刻意的：试跑只回答「这个地址通不通」，它的参数与任何模块都无关；
   * 写进去会让画布上绑定同一接口的模块突然显示成「调试参数」的结果。
   */
  async function testSource(source: LowCodeDataSource): Promise<LowCodeDataSourceResult> {
    if (source.kind === 'base') {
      const value = getByPath(baseSnapshot.value, source.path)
      return {
        ok: true,
        data: value,
        notice: pathMissNotice(value, source.path, baseSnapshot.value, 'base'),
        durationMs: 0,
      }
    }
    const scope = JSON.parse(JSON.stringify(baseSnapshot.value)) as Record<string, unknown>
    markLoading(`test:${source.id}`, true)
    try {
      if (!isIpcAvailable()) {
        return await fetchInBrowser(source, source.testRequest, scope)
      }
      return await bridge.lowcode.resolveDataSource(
        JSON.parse(JSON.stringify(source)) as LowCodeDataSource,
        scope,
        undefined,
        true,
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      }
    } finally {
      markLoading(`test:${source.id}`, false)
    }
  }

  /**
   * 执行页面初始化动作：把数据源结果注入基座。
   *
   * 顺序很重要 —— 先算 http 源（初始化动作多半引用它们），
   * 再注入，最后才算 base 源（它们依赖刚注入的数据），
   * 否则「基座数据源」会在注入前被算成 undefined 并一直空着。
   */
  function applyInitActions() {
    const current = page.value
    if (!current) return
    const actions = current.initActions ?? []
    if (!actions.length) {
      if (Object.keys(injected.value).length) injected.value = {}
      return
    }
    const next: Record<string, unknown> = {}
    for (const action of actions) {
      const key = (action.key ?? '').trim()
      if (!key) continue
      let value: unknown
      if (action.sourceId) {
        const result = resolved[action.sourceId]
        value = getByPath(result?.data, action.path)
      } else {
        value = action.value
      }
      setByPath(next, key, value)
    }
    injected.value = next
  }

  /**
   * 全量刷新（打开页面 / 手动点刷新 / 数据源配置变化）。
   *
   * **接口**只算页面真正用得到的（`usedSourceIds`）：页面里常常留着几条还没接线的
   * 接口草稿，全量请求的后果是「我只用了一个接口，预览却发了三个请求」，而且任何
   * 草稿接口报错都会把错误条推到画布上。判定规则与产物运行时共用同一份实现，
   * 避免「编辑器请求了、产物没请求」这种两边不一致。
   *
   * **基座**一律全算：它是内存求值，不发任何请求，所以「省掉请求」对它没有意义；
   * 反过来，跳过未使用的基座源会直接吃掉它的诊断能力 —— 用户新建一个基座源、
   * 把路径填错，绑定面板本该提示「取值路径没命中，基座现有字段：…」，
   * 一旦跳过就只剩一句「该数据源还没解析」，完全指不到真正的原因。
   *
   * 未使用的**接口**仍然可以在面板里点「试跑」单独解析（走 `resolveOne`），
   * 不受这里限制 —— 接线之前先确认接口通不通是正常流程。
   */
  async function resolveAll(): Promise<void> {
    const current = page.value
    const all = current?.dataSources ?? []
    /**
     * ★ 第一步：跑页面初始化代码。
     *
     * 必须在这里、在**任何**请求发出之前跑完：
     *  - 接口的参数 / header / body 支持 `{{key}}` 插值，值从基座取；
     *    初始化代码常常正是「先把这些 key 算出来」的那一段（从 URL、localStorage
     *    还原筛选条件），晚一步跑，第一次请求带出去的就是空参数；
     *  - 初始化动作注入完还要再参与求值，顺序上也该在它前面。
     * 位置与产物运行时（RUNTIME_SCRIPT 的 start → runInitCode）完全一致。
     */
    const pageCode = runPageInitCode()
    initCodeBase.value = pageCode.base
    initCodeError.value = pageCode.error
    /**
     * ★ 第二步：跑各模块的初始化代码。
     *
     * 在页面代码之后、任何请求之前：模块代码常常正是「给这个模块自己派生一份
     * 显示数据」的那一段，晚一步跑，首次请求带出去的插值就是空的；
     * 它也只能读到页面代码已经写好的基座，所以必须排在后面。
     */
    applyBlockInitCode(pageCode.base)
    /**
     * 接口：按 `pageCallsOf` 得到的**调用清单**逐条请求。
     *
     * 不再按 `usedSourceIds` 去重 —— 同一个接口在不同模块上配了不同参数时，
     * 那是两次必须分别发生的调用，按 sourceId 去重会让第二套参数永远不发请求。
     * 调用清单的判定规则（哪些算「用到了」）与产物运行时共用 `pageCallsOf`。
     */
    const calls = pageCallsOf(current)
    /* 本轮刷新的计时基准：轮询用它判断「还没取过的调用」是否到点 */
    refreshedAt = Date.now()
    const httpCalls = calls.filter((call) => {
      const source = all.find((item) => item.id === call.sourceId)
      return source?.kind === 'http'
    })
    const baseSources = all.filter((source) => source.kind === 'base')

    await Promise.all(httpCalls.map((call) => {
      const source = all.find((item) => item.id === call.sourceId)
      return source ? resolveCall(call, source) : Promise.resolve()
    }))
    applyInitActions()
    // 基座源只读内存，同步解析；放在注入之后才能拿到刚写入的主数据
    await Promise.all(baseSources.map((source) => resolveOne(source)))

    /**
     * 参数里带 `{{@变量}}` 的调用：变量值变了就补一轮请求。
     *
     * 与产物运行时（dynamic-runtime 的 refetchBlockVarCalls）同一套语义 ——
     * 这里少做一步，编辑器里就会停在「第一屏拿到空参数」的状态，而产物是好的，
     * 用户看到的是「编辑器预览不对、导出却对」，无从判断该信哪边。
     *
     * 典型的依赖链：列表接口回来 → 它的变量拿到第一行 id → 详情接口的参数
     * `{{@firstId}}` 这才有值。首屏发详情请求时列表还没回来，那一轮必然是空参数。
     */
    await refetchBlockVarCalls(httpCalls, all)
    applyInitActions()
    await Promise.all(baseSources.map((source) => resolveOne(source)))

    restartAutoRefresh()
  }

  /**
   * 补一轮「参数依赖本模块变量」的调用。
   *
   * 只重发变量快照真的变了的那些；变量仍是空值的跳过（空参数重发只会拿到
   * 同样的空结果，白白多打一次请求）。轮次上限 2，覆盖「列表 → 详情」这种
   * 一两层依赖，同时避免「变量每轮都变」互相触发的死循环。
   */
  async function refetchBlockVarCalls(
    httpCalls: LowCodeCall[],
    all: LowCodeDataSource[],
  ): Promise<void> {
    let round = 0
    while (round < 2) {
      const due: LowCodeCall[] = []
      for (const call of httpCalls) {
        if (!call.blockId || !hasBlockVarRefs(call.request)) continue
        const stamp = snapshotBlockVars(call)
        if (!stamp || sentVars.get(call.key) === stamp) continue
        due.push(call)
      }
      if (!due.length) return
      round += 1
      await Promise.all(due.map((call) => {
        const source = all.find((item) => item.id === call.sourceId)
        return source ? resolveCall(call, source) : Promise.resolve()
      }))
      applyInitActions()
      await Promise.all(
        all.filter((source) => source.kind === 'base').map((source) => resolveOne(source)),
      )
    }
  }

  /**
   * 一条调用「参数里引用了哪些变量、它们现在是什么值」的指纹。
   *
   * 只算这条调用**真正引用的那几个变量**，不能算整个命名空间：
   * 命名空间里还包括这条调用自己的产出（`detail` 变量就是详情接口的结果），
   * 算上它会让「请求回来 → 变量变了 → 再发一次」自己触发自己，
   * 每次加载都稳定多发一轮请求。与产物运行时（dynamic-runtime 的 snapshotVars）
   * 同一规则，否则编辑器里请求次数与产物对不上。
   */
  function snapshotBlockVars(call: LowCodeCall): string {
    if (!call.blockId) return ''
    const vars = blockVarValues(call.blockId)
    const names = blockVarRefsOf(call.request?.body)
    for (const item of call.request?.query ?? []) {
      if (item?.key) names.push(...blockVarRefsOf(item.key))
      if (item?.value) names.push(...blockVarRefsOf(item.value))
    }
    for (const item of Array.isArray(call.request?.headers) ? call.request!.headers : []) {
      if (item?.key) names.push(...blockVarRefsOf(item.key))
      if (item?.value) names.push(...blockVarRefsOf(item.value))
    }
    const picked: Record<string, unknown> = {}
    let any = false
    for (const name of names) {
      /** `rows.0.id` 这种写法取根名去查：命名空间里的 key 是 `rows` */
      const root = String(name).split('.')[0].split('[')[0]
      if (root && root in vars) {
        picked[root] = vars[root]
        any = true
      }
    }
    if (!any) return ''
    try {
      return JSON.stringify(picked)
    } catch {
      return ''
    }
  }

  /**
   * 按 refreshInterval 起定时器；参与轮询的是「调用清单」里的 http 调用。
   *
   * 调度方式与产物运行时（dynamic-runtime 的 pollLoop）保持一致：
   *
   *  - **按到期时间排下一次**，不固定心跳。固定心跳下，接口的完成时刻与心跳
   *    节拍是错开的，下一跳检查时常差往往「差一点点」，于是填 1200ms 的接口
   *    实际两三跳才刷一次；用到期时间调度，间隔就是用户填的那个值。
   *  - 间隔下限 1000ms，与产物一致（填 500 不会真的每半秒打一次）。
   *  - 只有到点的调用才请求；`refreshInterval = 0` 的接口根本不进这个集合，
   *    与界面上「0 = 只在打开时取一次」的说法一致。
   */
  function restartAutoRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    const all = page.value?.dataSources ?? []
    const periodic = pageCallsOf(page.value)
      .map((call) => ({ call, source: all.find((item) => item.id === call.sourceId) }))
      .filter((item): item is { call: LowCodeCall; source: Extract<LowCodeDataSource, { kind: 'http' }> } =>
        item.source?.kind === 'http' && Number(item.source.refreshInterval) > 0,
      )
    if (!periodic.length) return

    /** 距最近一条调用到点还有多少毫秒；没有任何轮询项时返回 null */
    const nextDelay = (): number | null => {
      const now = Date.now()
      let min: number | null = null
      for (const { call, source } of periodic) {
        const interval = Math.max(1000, Number(source.refreshInterval))
        /**
         * 没有结果时用「本轮刷新的开始时刻」当基准，而不是 0。
         * 用 0 会让 `now - 0` 必然大于任何间隔，首屏请求还没回来就被判成到期，
         * 于是同一条调用被立刻再发一次。
         */
        const last = resolved[call.key]?.updatedAt ?? refreshedAt
        const delta = Math.max(0, last + interval - now)
        if (min === null || delta < min) min = delta
      }
      return min
    }

    const tick = () => {
      const now = Date.now()
      let dirty = false
      for (const { call, source } of periodic) {
        const interval = Math.max(1000, Number(source.refreshInterval))
        const last = resolved[call.key]?.updatedAt ?? refreshedAt
        if (now - last >= interval) {
          dirty = true
          void resolveCall(call, source)
        }
      }
      // 自动刷新后初始化注入也要跟着更新，否则基座里还是上一轮的数据
      if (dirty) applyInitActions()
      const delay = nextDelay()
      if (delay === null) return
      // 下限 50ms：一批调用都到点时会算出 0，不能退化成忙循环
      refreshTimer = setTimeout(tick, Math.max(50, delay))
    }

    refreshTimer = setTimeout(tick, Math.max(50, nextDelay() ?? 0))
  }

  /**
   * 求一个属性的「实际显示值」。
   *
   * 字面量直接返回；绑定则先看绑定里写的 sourceId（没有就取实例上的 dataSourceId，
   * 再没有就当作直接读基座数据），然后按路径取值。
   * 「没写」与「显式写了空（页面基座）」必须分开，见 `bindingSourceId`。
   *
   * 取结果时要带上绑定自己的参数覆盖算出调用键 —— 否则「同一个接口 + 两套参数」
   * 会读到同一条缓存，列表 A 显示成列表 B 的数据。
   */
  function resolveProp(block: LowCodeBlockInstance, key: string): unknown {
    /**
     * 代码里 `ctx.setProp(...)` 写过的值最优先。
     *
     * 放在最前面而不是最后：下面几条路径（字面量 / 基座 / 接口）都可能拿到值，
     * 「用户显式写了一次」必须赢过它们，否则会出现「我明明在代码里改了、
     * 接口一回来又被盖回去」。
     */
    const over = propOverrides.value[block.id]
    if (over && key in over) return over[key]

    const entry = block.props[key]
    if (!entry) return undefined
    if (entry.kind === 'literal') return entry.value
    /**
     * 读本模块变量：路径第一段是变量名（`articles` / `ctx.var()` 写的名字），
     * 后面是变量内部的子路径。求值走 `blockVarValues` —— 与 `{{@变量}}`、
     * 事件里注入的形参是**同一份**变量表，所以「事件里能读到的值」与
     * 「属性上显示的值」不会出现两份不同的结果。
     */
    if (isModuleVarBinding(entry)) {
      return moduleVarBindingValue(entry, blockVarValues(block.id))
    }
    const sourceId = bindingSourceId(entry, block.dataSourceId)
    if (!sourceId) {
      return getByPath(baseSnapshot.value, entry.path)
    }
    const source = resolved[callKeyOf(sourceId, entry.request, block.id)]
    if (!source) return undefined
    return getByPath(source.data, entry.path)
  }

  /** 一个模块的整份属性值（绑定已求值）—— 交给 `LowCodeBlockView` 渲染 */
  function resolvedProps(block: LowCodeBlockInstance): Record<string, unknown> {
    const output: Record<string, unknown> = {}
    for (const key of Object.keys(block.props ?? {})) {
      output[key] = resolveProp(block, key)
    }
    return output
  }

  /** 某个数据源当前的结果（属性面板里展示「已取到 N 条」或错误） */
  function sourceState(sourceId: string): LowCodeResolvedSource | undefined {
    return resolved[sourceId]
  }

  /**
   * 数据源 / 初始化动作 / 基座底稿变化时重新解析。
   *
   * 三条都要监听：
   *  - 数据源配置变了（改 URL、加一条）；
   *  - 初始化动作变了（新增注入、换 key）；
   *  - baseData 变了（用户手改基座 JSON）。
   * 用 JSON 字符串做比较键，避免对象每次重建都触发。
   *
   * 初始化代码**不在**这里：改代码不该顺手把整页接口重发一遍
   * （用户敲完两行 JS 失焦一次就发一轮请求，太吵）。它走下面那个轻量 watch。
   */
  watch(
    () => {
      const current = page.value
      if (!current) return ''
      return [
        (current.dataSources ?? []).map((source) => `${source.id}:${JSON.stringify(source)}`).join('|'),
        JSON.stringify(current.initActions ?? []),
        JSON.stringify(current.baseData ?? {}),
      ].join('::')
    },
    () => {
      void resolveAll()
    },
    { immediate: true },
  )

  /**
   * 初始化代码变了：只重跑代码 + 重算「基座」类型的数据源。
   *
   * - 不重发接口：代码的职责是「在请求前把基座准备好」，改它不影响已经取到的数据；
   *   真要连同数据一起重算时用户会点「刷新数据」（那条走 resolveAll）。
   * - 但基座源必须重算：它是「按路径读基座」的内存快照，代码改了它的取值就变了，
   *   不重算的话绑定到基座源的模块会一直显示旧值。
   * `immediate: false`：首屏由上面那个 watch 的 resolveAll 负责（里面已经跑过代码）。
   */
  watch(
    () => page.value?.initCode ?? '',
    () => {
      void refreshAfterInitCode()
    },
  )

  /**
   * 任一模块的初始化代码变了：和页面级同款轻量刷新。
   *
   * 只监听「每段代码本身」，不监听 blocks 的整体结构 —— 拖动排序、改备注名、
   * 改属性值都不该把这段代码重跑一遍（它会写基座，重跑等于悄悄重置用户的数据）。
   * 用 join 成一个比较键：模块增删或某一段改字才会变。
   */
  watch(
    () =>
      (page.value?.blocks ?? [])
        .map((block) => `${block.id}:${blockInitCode(block)}`)
        .join('\u0000'),
    () => {
      void refreshAfterInitCode()
    },
  )

  /**
   * 初始化代码变了之后的轻量刷新：重跑代码 → 重算基座源 → 重跑初始化动作。
   *
   * - 不重发接口：代码的职责是「在请求前把基座准备好」，改它不影响已经取到的数据；
   *   真要连同数据一起重算时用户会点「刷新数据」（那条走 resolveAll）。
   * - 基座源必须重算：它是「按路径读基座」的内存快照，代码改了它的取值就变了。
   * - 初始化动作必须跟着重跑：动作的值可能就是从基座源里取的，
   *   只更新源不重跑动作，「代码写 filters → 动作注入 query」这类链路会停在旧值。
   *
   * 页面代码与模块代码在这里必须**连着跑**：模块代码读的是页面代码写过的基座，
   * 只重跑其中一层，另一层的效果就会丢。
   */
  async function refreshAfterInitCode(): Promise<void> {
    const pageCode = runPageInitCode()
    initCodeBase.value = pageCode.base
    initCodeError.value = pageCode.error
    applyBlockInitCode(pageCode.base)
    await recomputeBaseLayer()
  }

  /** 纯内存的那一层（基座源 + 初始化动作），不碰任何网络 */
  async function recomputeBaseLayer(): Promise<void> {
    const baseSources = (page.value?.dataSources ?? []).filter((source) => source.kind === 'base')
    if (baseSources.length) {
      await Promise.all(baseSources.map((source) => resolveOne(source)))
    }
    applyInitActions()
  }

  /** 手动执行一次初始化注入（面板里的「执行初始化」按钮） */
  async function runInitActions(): Promise<void> {
    await resolveAll()
  }

  /**
   * 手动跑一次「初始化代码」（面板上的「立即执行」）。
   *
   * 刻意**只跑代码、不发接口**：这个按钮的用途是「我改了两行 JS，想马上看它写进
   * 基座对不对」，等一圈接口会让反馈变成几秒钟。但它会顺带重算基座源与初始化动作
   * （纯内存，立即出结果），否则画布上绑定基座的模块还停在旧值。
   */
  function runInitCode(): { ok: boolean; error?: string; base: Record<string, unknown> } {
    const pageCode = runPageInitCode()
    initCodeBase.value = pageCode.base
    initCodeError.value = pageCode.error
    /** 模块代码叠在页面代码之后，连着跑才是完整的一层基座 */
    applyBlockInitCode(pageCode.base)
    /** 同步把内存那层跟着刷新（基座源 / 初始化动作都是内存求值，不等异步） */
    void recomputeBaseLayer()
    return {
      ok: !initCodeError.value,
      error: initCodeError.value || undefined,
      base: blockInitBase.value ?? initCodeBase.value ?? {},
    }
  }

  /**
   * 手动跑一次某个模块的「模块初始化代码」（模块面板上的「立即执行」）。
   *
   * 与页面级那个按钮同一档：只跑代码、不发接口。但它必须重跑整条链
   * （页面代码 → 模块代码 → 基座源 → 初始化动作），否则「只跑这一段」拿到的
   * 基座是残缺的，用户会看到自己代码里读的字段莫名其妙是 undefined。
   *
   * 返回值带上这个模块自己的错误，面板据此决定弹什么。
   */
  function runBlockInitCodeNow(blockId: string): {
    ok: boolean
    error?: string
    base: Record<string, unknown>
  } {
    const pageCode = runPageInitCode()
    initCodeBase.value = pageCode.base
    initCodeError.value = pageCode.error
    applyBlockInitCode(pageCode.base)
    void recomputeBaseLayer()
    const error = blockInitErrors.value[blockId] ?? ''
    return {
      ok: !error,
      error: error || undefined,
      base: blockInitBase.value ?? pageCode.base,
    }
  }

  function dispose() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
  }

  return {
    resolved,
    loadingIds,
    injected,
    baseSnapshot,
    /** 初始化代码跑完后的基座（运行时）/ 最近一次报错 —— 面板用来展示 */
    initCodeBase,
    initCodeError,
    /** 模块初始化代码跑完后的基座 / 按模块记的报错 —— 模块面板用来展示 */
    blockInitBase,
    blockInitErrors,
    /** 模块初始化代码里 `ctx.var(...)` 注入的变量：blockId → { 变量: 值 } */
    blockInitVars,
    /** 「谁在听哪些事件」：作用域名（模块 id / page）→ 事件名清单 */
    busListeners,
    /** 最近若干次总线发射（诊断用） */
    busTrace,
    /** 代码里 `ctx.setProp(...)` 写入的属性覆盖：blockId → { 属性: 值 } */
    propOverrides,
    runInitCode,
    runBlockInitCodeNow,
    resolveOne,
    resolveAll,
    /** 「试跑」专用：用接口上的 testRequest 打一次，结果不进结果表 */
    testSource,
    runInitActions,
    resolveProp,
    resolvedProps,
    /** 本模块命名空间里的变量当前值（属性变量 + ctx.var()）—— 面板绑定自检要用 */
    blockVarValues,
    sourceState,
    dispose,
  }
}

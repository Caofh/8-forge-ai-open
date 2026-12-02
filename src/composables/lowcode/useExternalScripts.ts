import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { LowCodeExternalScript, LowCodePage } from '@shared/lowcode/types'
import { activeExternalScripts } from '@shared/lowcode/utils'

/**
 * 页面级「script 外链」在**编辑器里**的加载器。
 *
 * 为什么编辑器也要真的加载：
 * 页面初始化代码、模块初始化代码、事件代码都在渲染层真实执行（`new Function`），
 * 用户写下 `$('.card')` / `echarts.init(el)` 之后，如果外链只出现在预览产物里，
 * 编辑器里就会立刻抛 `$ is not defined` —— 用户看到的是「代码在编辑器里报错、
 * 导出却正常」，几乎不可能自己判断该信哪一边。
 *
 * 加载顺序严格按 `externalScripts` 数组顺序串行：插件类脚本（jquery.validate、
 * echarts 的扩展组件）依赖前面的库已经就位，并行加载会让它们随机报
 * 「xxx is not a function」。
 */

export type ExternalScriptState = 'idle' | 'loading' | 'ready' | 'error'

export interface ExternalScriptStatus {
  state: ExternalScriptState
  error?: string
}

/**
 * 全应用共用的「已加载地址 → 已插入的 <script>」缓存。
 *
 * 放在模块作用域而不是 composable 内部：切换页面、切走再切回都会重建组件，
 * 缓存跟着销毁就会把同一个 jQuery 反复插进 `<head>` —— 重复执行同一个库
 * 轻则覆盖用户改过的全局，重则把已有插件挂载丢掉。
 */
const loaded = new Map<string, HTMLScriptElement>()

/**
 * 正在加载中的任务（key → promise）。
 *
 * 与 `loaded` 分开：加载中的那条还不能算「已完成」，但也不能再插一次 ——
 * 否则同一个地址在下载期间被两次 apply 命中，就会并行插两个 script，
 * 库里的全局会被初始化两遍。
 */
const inflight = new Map<string, Promise<void>>()

/** 同一地址 + 同一 type 才算同一个脚本（同一个文件也可能被当 ESM 引一次） */
function keyOfScript(item: LowCodeExternalScript): string {
  const type = item.type === 'module' ? 'module' : 'classic'
  return `${type}|${(item.src ?? '').trim()}`
}

/**
 * 插入一个 `<script>` 并等它真的执行完。
 *
 * 失败时**把元素从 head 里摘掉**：一个返回 404 的 `<script src>` 会一直挂在
 * head 里，既没有任何用处，也会让用户在下一次「重新加载」时看到两条同名记录，
 * 以为是框架重复插入了。摘掉之后，地址改对就是干净的一次插入。
 */
function loadScript(item: LowCodeExternalScript): Promise<void> {
  const key = keyOfScript(item)
  const running = inflight.get(key)
  if (running) return running

  const task = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script')
    const src = (item.src ?? '').trim()
    if (item.type === 'module') el.type = 'module'
    el.src = src
    el.async = false
    /**
     * 打上标记：控制台里 `document.querySelectorAll('[data-lc-external]')`
     * 就能确认「到底注入了哪几个、顺序对不对」，排查「地址配了但没有 $」时
     * 少走一大圈。
     */
    el.dataset.lcExternal = key
    el.addEventListener('load', () => {
      loaded.set(key, el)
      resolve()
    })
    el.addEventListener('error', () => {
      el.remove()
      reject(new Error(`外链加载失败：${src}`))
    })
    document.head.appendChild(el)
  })

  inflight.set(key, task)
  /**
   * 无论成败都退出「加载中」：失败的那条不留缓存，改对地址后能立刻重试成功。
   * 两个回调都要给 —— 只挂 `finally` 会派生出一个**没人接的 rejected promise**，
   * 浏览器会把「某条外链 404」当成未捕获异常报出来，看起来像框架自己崩了。
   */
  task.then(
    () => inflight.delete(key),
    () => inflight.delete(key),
  )
  return task
}

/** 地址形态的粗校验（面板上做即时提示，不阻塞输入、不阻塞落盘） */
export function externalScriptHint(src: string): string {
  const value = (src ?? '').trim()
  if (!value) return ''
  if (/^(https?:)?\/\//i.test(value) || value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) {
    return ''
  }
  return '地址建议写成完整 URL（https://…），或以 / 、./ 开头的站内路径'
}

export interface UseExternalScriptsResult {
  /** scriptId → 加载状态（面板据此显示「加载中 / 已加载 / 失败」） */
  states: Ref<Record<string, ExternalScriptStatus>>
  /** 手动重载（面板上的「重新加载」） */
  reload: () => Promise<void>
}

/**
 * 输入停顿多久才真的去加载。
 *
 * 地址是一路敲出来的：每敲一个字符就插一次 `<script>`，等于把一个地址的
 * 每一个前缀都请求一遍 —— 不但一片 404，而且这些失败的 script 会一直躺在
 * head 里（`http:` / `https:` 前缀那几条尤其明显）。350ms 是「打字不会卡断」
 * 又能让粘贴后立刻生效的区间。
 */
const QUIET_MS = 350

export function useExternalScripts(page: Ref<LowCodePage | null>): UseExternalScriptsResult {
  const states = ref<Record<string, ExternalScriptStatus>>({})

  /**
   * 轮次令牌：用户连续改地址时，上一轮还在 await 里，这一轮已经开始。
   * 没有令牌的话，旧那轮的 `ready` 会盖掉新一轮的 `error`（反过来也一样），
   * 面板上就会显示成一个与当前地址无关的状态。
   */
  let token = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  /**
   * 把「已经不该出现」的 script 从 head 里摘掉。
   *
   * 两种来源：用户取消勾选 / 删掉了一条；或者地址改成了新的。
   * 只摘 DOM，不动已经执行过的全局 —— 那一步浏览器也没法回退，
   * 但至少 head 里的记录与面板上的配置是一一对应的。
   */
  function pruneHead(keepKeys: Set<string>) {
    for (const [key, el] of [...loaded.entries()]) {
      if (keepKeys.has(key)) continue
      el.remove()
      loaded.delete(key)
    }
  }

  async function apply(): Promise<void> {
    const mine = ++token
    const list = activeExternalScripts(page.value)
    const keys = new Set(list.map((item) => keyOfScript(item)))
    pruneHead(keys)

    /** 先把「已经不在清单里」的状态清掉，避免删了配置还留着一条红字 */
    const kept: Record<string, ExternalScriptStatus> = {}
    for (const item of list) kept[item.id] = states.value[item.id] ?? { state: 'idle' }
    states.value = kept

    for (const item of list) {
      if (mine !== token) return
      const key = keyOfScript(item)
      /**
       * 已经加载过的直接标 ready：这一步必须跳过 `loadScript`，
       * 否则「重新加载」按钮会把整页依赖的库再执行一遍。
       */
      if (loaded.has(key)) {
        states.value = { ...states.value, [item.id]: { state: 'ready' } }
        continue
      }
      states.value = { ...states.value, [item.id]: { state: 'loading' } }
      try {
        await loadScript(item)
        if (mine !== token) return
        states.value = { ...states.value, [item.id]: { state: 'ready' } }
      } catch (error) {
        if (mine !== token) return
        states.value = {
          ...states.value,
          [item.id]: {
            state: 'error',
            error: error instanceof Error ? error.message : String(error),
          },
        }
        /**
         * 一条失败**不中断**后面的：后一条可能是与它无关的另一个库，
         * 用户真正想要的（比如图表库）还能用上，不该被前一条的地址打错拖累。
         */
      }
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void apply()
    }, QUIET_MS)
  }

  /**
   * 用「地址清单」做监听键，而不是整个 page：
   * 改页面底色、改模块属性都会换掉 page 对象引用，那些不该触发重新加载。
   */
  watch(
    () => activeExternalScripts(page.value).map((item) => keyOfScript(item)).join('\u0000'),
    () => {
      schedule()
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer)
  })

  return {
    states,
    /** 手动重载：跳过防抖，立刻走一遍（已加载的地址仍然不会重复插入） */
    reload: async () => {
      if (timer) clearTimeout(timer)
      timer = null
      await apply()
    },
  }
}

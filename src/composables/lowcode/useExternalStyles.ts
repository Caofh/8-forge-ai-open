import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { LowCodeExternalStyle, LowCodePage } from '@shared/lowcode/types'
import { activeExternalStyles } from '@shared/lowcode/utils'
import { scopeCssTo } from '@/utils/lowcode-external-css'

/**
 * 页面级「CSS 外链」在**编辑器里**的加载器。
 *
 * 为什么编辑器也要真的生效：画布上看到的就是成品页面的样子。
 * 如果外链只出现在预览产物里，用户在面板里配了 Bootstrap 之后画布毫无变化，
 * 他会以为「这个引用功能没生效」，而真相是画布根本没加载。
 *
 * ── 与 script 那一份的关键差别 ────────────────────────────────────────
 * script 可以直接往 `<head>` 插 `<script src>`；样式表**不能**这么做：
 *  1. 文档级的样式表会给整个编辑器换皮（Bootstrap 的 `*,body` 重置极彻底），
 *     左侧模块库、右侧属性面板会一起被重置，看起来像「框架被配崩了」；
 *  2. index.html 的 CSP `style-src` 只放行本站与 fonts.googleapis.com，
 *     远程样式表会被直接拦掉，面板上永远显示「加载失败」。
 *
 * 所以这里改成：`fetch` 回 CSS 文本 → 给每条选择器加上画布根前缀
 * （见 `@/utils/lowcode-external-css`）→ 以 `<style>` 注入（'unsafe-inline' 已放行）。
 * 样式只在画布内生效，画布上看到的仍然是「这张样式表真的起作用了」。
 *
 * 预览 / 导出不走这条路：那里没有任何隔离需要，直接输出原始 `<link>`。
 */

export type ExternalStyleState = 'idle' | 'loading' | 'ready' | 'error'

export interface ExternalStyleStatus {
  state: ExternalStyleState
  error?: string
}

/**
 * 已注入的样式（href → `<style>` 元素）。
 *
 * 放在模块作用域而不是 composable 内部：切页面会重建组件，缓存跟着销毁
 * 就会把同一张样式表反复注入；后注入的那份会盖掉用户后来的覆盖样式。
 */
const inserted = new Map<string, HTMLStyleElement>()

/** 正在加载中的任务（href → promise），避免下载期间被两次 apply 命中、并行注入两份 */
const inflight = new Map<string, Promise<void>>()

/** 地址就是唯一身份 */
function keyOfStyle(item: LowCodeExternalStyle): string {
  return (item.href ?? '').trim()
}

/**
 * 取一张样式表的文本、限定到画布内、注入。
 *
 * `fetch` 而不是 `<link>`：拿不到文本就没法加作用域前缀。CDN 上的样式表
 * 绝大多数都带 `Access-Control-Allow-Origin: *`（cdnjs / jsdelivr / unpkg /
 * bootstrapcdn 全都带），所以这条路在真实场景里是通的；不带 CORS 头的地址
 * 会以「加载失败」结束，提示文案里点名了这个原因 —— 而不是让它静默失败。
 */
async function loadStyle(item: LowCodeExternalStyle, rootSelector: string): Promise<void> {
  const key = keyOfStyle(item)
  const running = inflight.get(key)
  if (running) return running

  const task = (async () => {
    let text = ''
    try {
      const res = await fetch(key, { credentials: 'omit' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      text = await res.text()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`样式表加载失败：${key}（${reason}）`)
    }

    const scoped = scopeCssTo(text, rootSelector, key)
    if (!scoped.trim()) throw new Error(`样式表内容为空或无法解析：${key}`)

    const el = document.createElement('style')
    el.dataset.lcExternalStyle = key
    el.textContent = scoped
    /**
     * 插到 head 末尾：既是「内置样式之后」（用户配的主题要能覆盖内置样式），
     * 也让多张外链之间按面板顺序层叠。
     */
    document.head.appendChild(el)
    inserted.set(key, el)
  })()

  inflight.set(key, task)
  /** 失败的那条不留缓存，地址改对后能立刻重试成功 */
  task.then(
    () => inflight.delete(key),
    () => inflight.delete(key),
  )
  return task
}

/** 地址形态的粗校验（面板上做即时提示，不阻塞输入、不阻塞落盘） */
export function externalStyleHint(href: string): string {
  const value = (href ?? '').trim()
  if (!value) return ''
  if (/^(https?:)?\/\//i.test(value) || value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) {
    return ''
  }
  return '地址建议写成完整 URL（https://…），或以 / 、./ 开头的站内路径'
}

export interface UseExternalStylesResult {
  /** styleId → 加载状态（面板据此显示「加载中 / 已加载 / 失败」） */
  states: Ref<Record<string, ExternalStyleStatus>>
  /** 手动重载（面板上的「重新加载」） */
  reload: () => Promise<void>
}

/**
 * 输入停顿多久才真的去加载。
 *
 * 与 script 那份同一个理由：地址是一路敲出来的，每敲一个字符 fetch 一次
 * 等于把一个地址的每个前缀都请求一遍。350ms 是「打字不会卡断」又能让
 * 粘贴后立刻生效的区间。
 */
const QUIET_MS = 350

export function useExternalStyles(
  page: Ref<LowCodePage | null>,
  /** 画布根选择器：所有规则都被限定在它之内 */
  rootSelector = '.lc-canvas',
): UseExternalStylesResult {
  const states = ref<Record<string, ExternalStyleStatus>>({})

  /** 轮次令牌：连续改地址时，旧那轮的状态不能盖掉新一轮（理由同 useExternalScripts） */
  let token = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  /** 摘掉「已经不该出现」的样式：用户取消勾选 / 删掉了一条 / 地址改了 */
  function pruneHead(keepKeys: Set<string>) {
    for (const [key, el] of [...inserted.entries()]) {
      if (keepKeys.has(key)) continue
      el.remove()
      inserted.delete(key)
    }
  }

  async function apply(): Promise<void> {
    const mine = ++token
    const list = activeExternalStyles(page.value)
    const keys = new Set(list.map((item) => keyOfStyle(item)))
    pruneHead(keys)

    /** 先把「已经不在清单里」的状态清掉，避免删了配置还留着一条红字 */
    const kept: Record<string, ExternalStyleStatus> = {}
    for (const item of list) kept[item.id] = states.value[item.id] ?? { state: 'idle' }
    states.value = kept

    for (const item of list) {
      if (mine !== token) return
      const key = keyOfStyle(item)
      /** 已经注入过的直接标 ready：否则「重新加载」会把整页样式再走一遍 */
      if (inserted.has(key)) {
        states.value = { ...states.value, [item.id]: { state: 'ready' } }
        continue
      }
      states.value = { ...states.value, [item.id]: { state: 'loading' } }
      try {
        await loadStyle(item, rootSelector)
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
        /** 一条失败不中断后面的：后一条可能是与它无关的另一张样式表 */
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
   * 改模块属性、改基座数据都会换掉 page 对象引用，那些不该触发重新加载。
   */
  watch(
    () => activeExternalStyles(page.value).map((item) => keyOfStyle(item)).join('\u0000'),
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
    /** 手动重载：跳过防抖，立刻走一遍（已注入的地址仍然不会重复注入） */
    reload: async () => {
      if (timer) clearTimeout(timer)
      timer = null
      await apply()
    },
  }
}

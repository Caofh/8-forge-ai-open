import type { LowCodeAssistSurface } from '@shared/lowcode/types'

/**
 * 「AI 助手」对话记录：按 **页面 / 模块** 维度存在 localStorage。
 *
 * 为什么不落主进程（agents/lowcode 下建文件）：
 *  - 它只是「我上一轮让 AI 改了这段代码」的上下文，不是页面数据的一部分，
 *    不该跟着页面 JSON 一起被导出 / 提交 / 备份；
 *  - 会话里带整段代码，写在页面 JSON 里会把文件撑大好几倍，
 *    而它失效的场景（换机器、清缓存）本来也无所谓。
 *
 * 一个模块同一时间只留一条记录（存进去就覆盖上一条），所以这里是「覆盖式」的：
 *  - `saveAssistTurns` 覆盖；
 *  - 「新会话」= `clearAssistTurns`，旧内容不留档。
 *
 * key 的形状（前缀统一，删除时才好按前缀整片清）：
 *
 *   lowcode:code-assist:v1:page:<pageId>                     页面初始化代码
 *   lowcode:code-assist:v1:page:<pageId>:block:<blockId>     某模块（初始化代码 / 事件代码共用一条）
 *   lowcode:code-assist:v1:protocol:<protocolId>             编辑模块源代码
 */

const KEY_PREFIX = 'lowcode:code-assist:v1:'

/** 一次会话最多留多少轮（用户 + 助手各算一轮的一半，50 条足够翻回去看） */
const MAX_TURNS = 50
/** 单条记录的软上限：超了就从最早的一轮开始丢，避免把 localStorage 写满 */
const MAX_BYTES = 512 * 1024

export type StoredAssistTurn = {
  role: 'user' | 'assistant'
  text: string
  code?: string
  /** 发这一轮时编辑器里的代码快照：重新打开时「本次改动」还要能算出来 */
  before?: string
  applied?: boolean
  failed?: boolean
  /** 这一轮改的是哪一段（页面初始化 / 模块初始化 / 事件 / 协议源码），混合历史时用于标注 */
  surface?: LowCodeAssistSurface
  label?: string
  /**
   * 这一轮带了几张截图。
   *
   * 只记数字、不记图：一张截图 base64 后动辄几百 KB，而单条记录的上限就是 512KB，
   * 存进去会把整段对话挤掉。回看不到图能接受，历史被挤没不能接受。
   */
  imageCount?: number
}

export function pageAssistKey(pageId: string): string {
  return `page:${pageId}`
}

export function blockAssistKey(pageId: string, blockId: string): string {
  return `page:${pageId}:block:${blockId}`
}

export function protocolAssistKey(protocolId: string): string {
  return `protocol:${protocolId}`
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    /* 隐私模式 / 存储被禁用时直接当「不记录」，不影响对话本身 */
    return null
  }
}

function fullKey(key: string): string {
  return `${KEY_PREFIX}${key}`
}

function normalizeTurn(raw: unknown): StoredAssistTurn | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null
  if (!role) return null
  const text = typeof item.text === 'string' ? item.text : ''
  const code = typeof item.code === 'string' ? item.code : undefined
  /* 既没话也没代码的脏数据直接丢：可能是上一次写到一半（配额超限）留下的 */
  if (!text.trim() && !code) return null
  return {
    role,
    text,
    code,
    before: typeof item.before === 'string' ? item.before : undefined,
    applied: item.applied === true,
    failed: item.failed === true,
    surface: typeof item.surface === 'string' ? (item.surface as LowCodeAssistSurface) : undefined,
    label: typeof item.label === 'string' ? item.label : undefined,
    imageCount: typeof item.imageCount === 'number' && item.imageCount > 0 ? item.imageCount : undefined,
  }
}

export function loadAssistTurns(key: string): StoredAssistTurn[] {
  const store = storage()
  if (!store || !key) return []
  try {
    const raw = store.getItem(fullKey(key))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map(normalizeTurn).filter((item): item is StoredAssistTurn => item !== null)
  } catch {
    /* 解析不了就当没有：一条坏记录不该让整个面板的 AI 栏打不开 */
    return []
  }
}

export function saveAssistTurns(key: string, turns: StoredAssistTurn[]): void {
  const store = storage()
  if (!store || !key) return
  if (!turns.length) {
    clearAssistTurns(key)
    return
  }

  let next = turns.slice(-MAX_TURNS)
  let text = JSON.stringify(next)
  while (text.length > MAX_BYTES && next.length > 1) {
    next = next.slice(1)
    text = JSON.stringify(next)
  }

  try {
    store.setItem(fullKey(key), text)
  } catch {
    /*
     * 配额满了：把这条记录删掉再试一次（宁可丢历史，也不要让「发一句话」这种
     * 核心操作因为写缓存失败而报错）。
     */
    try {
      store.removeItem(fullKey(key))
    } catch {
      /* 什么也做不了，忽略 */
    }
  }
}

export function clearAssistTurns(key: string): void {
  const store = storage()
  if (!store || !key) return
  try {
    store.removeItem(fullKey(key))
  } catch {
    /* 忽略 */
  }
}

/** 列出所有已存的逻辑 key（不含前缀），供按前缀整片清理用 */
function listStoredKeys(): string[] {
  const store = storage()
  if (!store) return []
  const keys: string[] = []
  try {
    for (let index = 0; index < store.length; index += 1) {
      const item = store.key(index)
      if (item && item.startsWith(KEY_PREFIX)) keys.push(item.slice(KEY_PREFIX.length))
    }
  } catch {
    /* 忽略 */
  }
  return keys
}

/**
 * 模块被删除：清掉这一个模块的对话记录（初始化代码与事件共用一条）。
 *
 * 按「同一个页面 + 同一个模块」**整段匹配**，而不是拿 id 做子串匹配：
 * 子串匹配会把 `b10` 当成 `b1`、把另一页里的同名模块一起删掉 —— 那已经是
 * 「删了别人的记录」。这里只清 `page:<p>:block:<b>` 本身，以及它将来可能
 * 挂出的下级（`:block:<b>:xxx`）。
 */
export function purgeBlockAssist(pageId: string, blockId: string): void {
  if (!pageId || !blockId) return
  const exact = blockAssistKey(pageId, blockId)
  const prefix = `${exact}:`
  for (const key of listStoredKeys()) {
    if (key === exact || key.startsWith(prefix)) clearAssistTurns(key)
  }
}

/**
 * 页面被删除：连页面初始化代码那条，以及这一页下所有模块的记录一起清掉。
 *
 * 必须按前缀扫：只清 pageId 那一条的话，几十个模块的记录会永远留在 localStorage 里，
 * 而且这些 key 再也不会被读到（页面都没了）—— 属于纯垃圾。
 */
export function purgePageAssist(pageId: string): void {
  if (!pageId) return
  const pageKey = pageAssistKey(pageId)
  const blockPrefix = `${pageKey}:block:`
  for (const key of listStoredKeys()) {
    if (key === pageKey || key.startsWith(blockPrefix)) clearAssistTurns(key)
  }
}

/** 模块协议被删除：清掉「编辑模块源代码」里那份对话 */
export function purgeProtocolAssist(protocolId: string): void {
  if (!protocolId) return
  clearAssistTurns(protocolAssistKey(protocolId))
}

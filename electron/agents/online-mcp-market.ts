import type { McpMarketItem } from '../../shared/agents/mcp-market'
import type { McpTransportType } from '../../shared/agents/mcp-types'
import { AgentErrors } from '../../shared/agents/errors'
import { MCP_MARKET_API as MCP_MARKET_ENDPOINT } from '../../shared/config/endpoints'

/**
 * 「插件市场 · MCP」：从线上表 `8ForgeAi_mcp_market` 拉可安装 MCP 服务列表。
 *
 * 接口实现：服务端 `8ForgeAi/mcpMarket` 控制器
 *
 *   GET /8ForgeAi/mcpMarket/get?test=1&status=1  → data.list[]（按 sort_num 升序）
 *
 * 三条约束来自接口自身实现（与 skillMarket / 官方推荐音乐 / 文档分享同源）：
 *
 * 1. **必须带 `test=1`**。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时直接返回
 *    `header中请传入token`；而中间件第一句就是 `if (para.test == 1)`。客户端没有 token 可传。
 *
 * 2. **入参是白名单**。多带一个字段就被整体拒绝（`存在不允许的字段: xxx`），
 *    所以缓存放穿透不能靠时间戳参数，只能靠 `cache: 'no-store'`。
 *
 * 3. 返回的 `mcp_key` 会作为安装后的全局 MCP server id（写进 mcp-servers.json），
 *    因此服务端已按 MCP_KEY_PATTERN 约束过；这里再校验一遍 —— 线上脏数据（手工改表、
 *    旧版本接口）不该让客户端写出一条 id 非法、或者根本连不上的服务。
 *
 * 与「技能」一样**不做本地兜底**：拉不到就如实报错（见 McpMarketFetchError），
 * 界面上给重试入口 —— 退回一份内置列表只会让用户以为线上还能装某些已经下架的东西。
 */

/** 线上接口基地址。允许环境变量覆盖，仅供联调脚本使用。 */
const MCP_MARKET_API = (process.env['8_FORGE_MCP_MARKET_API'] || '').trim()
  || MCP_MARKET_ENDPOINT

/** 请求超时：打开「MCP」tab 时拉一次，不能让弹窗无限转圈。 */
const REQUEST_TIMEOUT_MS = 8000

/** 服务端 mcp_key 的校验规则（与 服务端的 MCP_KEY_PATTERN 保持一致）。 */
const MCP_KEY_PATTERN = /^[a-z0-9]+([_-][a-z0-9]+)*$/

/** 接口返回的单条记录（字段按线上表命名）。 */
interface McpMarketApiItem {
  id?: number | string
  mcp_key?: unknown
  mcp_name?: unknown
  mcp_desc?: unknown
  usage_guide?: unknown
  type?: unknown
  command?: unknown
  args?: unknown
  url?: unknown
  headers?: unknown
  env?: unknown
  doc_url?: unknown
}

interface McpMarketApiResponse {
  data?: { list?: McpMarketApiItem[]; total?: number }
  msg?: string
  code?: number
  status?: string
}

/**
 * 拉取失败时抛这个而不是普通 Error：调用方（IPC handler / 装配「已安装」状态的地方）
 * 需要把「线上没拉到」和「本机状态读不出来」区分开，前者是网络 / 服务端问题，重试有效。
 */
export class McpMarketFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'McpMarketFetchError'
  }
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 接口把 args 解析成了数组；但老数据 / 手改表可能是 JSON 文本，两种都要能收。 */
function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item))
  const text = toText(value)
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : []
  } catch {
    return []
  }
}

/** headers / env：对象、JSON 文本、脏数据三种输入都要能收（脏数据当空对象）。 */
function toStringMap(value: unknown): Record<string, string> {
  let raw: unknown = value
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return {}
    try {
      raw = JSON.parse(text)
    } catch {
      return {}
    }
  }
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim()) continue
    if (item === undefined || item === null) continue
    out[key] = String(item)
  }
  return out
}

function normalizeTransportType(value: unknown): McpTransportType {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'http' || raw === 'sse' || raw === 'stdio') return raw
  return 'stdio'
}

/**
 * 把接口记录转成客户端条目。
 *
 * 只认「有合法 id + 连接信息完整」的行：id 非法就写不进配置；
 * stdio 没 command / http、sse 没 url 的话，装上去必然连不上 ——
 * 这类脏数据丢掉比在列表里摆一行装不上、或者装完报错的服务好。
 */
function normalizeItem(item: McpMarketApiItem): McpMarketItem | null {
  const id = toText(item.mcp_key)
  if (!id || !MCP_KEY_PATTERN.test(id)) return null

  const type = normalizeTransportType(item.type)
  const command = toText(item.command)
  const url = toText(item.url)
  if (type === 'stdio' && !command) return null
  if ((type === 'http' || type === 'sse') && !url) return null

  return {
    id,
    name: toText(item.mcp_name) || id,
    description: toText(item.mcp_desc),
    /*
     * 详情正文随列表一起取回：点「详情」时不该再等一次网络（与技能同一套做法）。
     * 走 toText 也就是顺手 trim 首尾空白 —— 运营只填了几个空行的行由此被判定成「没有详情」，
     * 弹窗里显示「暂未提供详细介绍」，而不是一片空白。
     */
    usageGuide: toText(item.usage_guide),
    type,
    command,
    args: toStringArray(item.args),
    url,
    headers: toStringMap(item.headers),
    env: toStringMap(item.env),
    docUrl: toText(item.doc_url),
  }
}

/** 最近一次成功拉到的目录（进程内缓存）：点「安装」时按 id 找配置，找不到才回源一次。 */
let cachedItems: McpMarketItem[] = []

function cacheItems(items: McpMarketItem[]) {
  cachedItems = items.slice()
  return items
}

/** 拉取 MCP 目录（不走缓存，总是回源）。 */
export async function fetchMcpMarketItems(): Promise<McpMarketItem[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(`${MCP_MARKET_API}/get?test=1&status=1`, {
      method: 'GET',
      // 白名单接口不能加时间戳参数，只能靠这个头避开 HTTP 缓存。
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) throw new McpMarketFetchError(`接口不可用：HTTP ${response.status}`)

    let payload: McpMarketApiResponse
    try {
      payload = (await response.json()) as McpMarketApiResponse
    } catch {
      throw new McpMarketFetchError('接口返回的不是合法 JSON')
    }
    if (payload.status !== 'success') {
      throw new McpMarketFetchError(payload.msg || `接口返回失败（HTTP ${response.status}）`)
    }

    const rawList = Array.isArray(payload.data?.list) ? payload.data.list : []
    // 接口已按 sort_num 排过，这里不再重排：顺序完全由服务端（运营侧）决定。
    return cacheItems(rawList.map(normalizeItem).filter((item): item is McpMarketItem => item !== null))
  } catch (error) {
    if (error instanceof McpMarketFetchError) throw error
    const base = error instanceof Error ? error.message : String(error)
    const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
    const causeText = cause instanceof Error ? cause.message : (cause ? String(cause) : '')
    throw new McpMarketFetchError(causeText ? `${base}（${causeText}）` : base)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 按 id 找目录条目：先查缓存，找不到再回源一次。
 *
 * 回源覆盖「列表是上一次打开的，服务端刚加了这个 MCP」以及「安装前一刻才启动过应用」
 * 两种时序；仍然找不到就是真的没有，返回 null 由调用方报错。
 */
export async function resolveMcpMarketItem(id: string): Promise<McpMarketItem | null> {
  const key = id.trim()
  if (!key) return null

  const cached = cachedItems.find((item) => item.id === key)
  if (cached) return cached

  const items = await fetchMcpMarketItems()
  return items.find((item) => item.id === key) ?? null
}

/** 只查进程内缓存的目录条目（**不发请求**），给「删除」这类纯本地操作用。 */
export function findCachedMcpMarketItem(id: string): McpMarketItem | null {
  const key = id.trim()
  if (!key) return null
  return cachedItems.find((item) => item.id === key) ?? null
}

/** 供上层复用的错误码，避免各处硬编码字符串。 */
export const MCP_MARKET_ITEM_NOT_FOUND = AgentErrors.MCP_MARKET_ITEM_NOT_FOUND

import { request } from '@/service/http'
import { MOCK_ENABLED } from '@/config'
import {
  mockCreateMcp,
  mockMcpList,
  mockRemoveMcp,
  mockUpdateMcp,
} from './mock'
import type {
  MarketListResult,
  McpMarketItem,
  McpMarketPayload,
} from '@/types/market'

/**
 * 插件市场（MCP）接口。
 *
 * 对应服务端：服务端的 mcpMarket 控制器
 *   GET  /8ForgeAi/mcpMarket/get?id&mcp_key&status&limit&page
 *   POST /8ForgeAi/mcpMarket/add
 *   POST /8ForgeAi/mcpMarket/update
 *   POST /8ForgeAi/mcpMarket/remove
 *
 * 同样只支持精确匹配条件，搜索在前端做。
 *
 * args / headers / env 三个字段：接口**出参**已经解析成数组 / 对象，
 * 但**入参**既接受数组 / 对象，也接受 JSON 文本。这里统一传数组 / 对象，
 * 让「表单里的结构」与「发出去的结构」长得一样，减少一次隐式转换。
 */

const BASE = '/8ForgeAi/mcpMarket'

const FETCH_LIMIT = 500

export async function fetchMcpMarketList(): Promise<MarketListResult<McpMarketItem>> {
  if (MOCK_ENABLED) return mockMcpList()

  const data = await request<MarketListResult<McpMarketItem>>({
    url: `${BASE}/get`,
    method: 'get',
    params: { limit: FETCH_LIMIT, page: 1 },
  })
  return {
    list: Array.isArray(data?.list) ? data.list : [],
    total: Number(data?.total ?? 0),
  }
}

/** 新增，返回新记录的 insertId（拿不到时为 null，调用方回退成重新拉列表） */
export async function createMcpMarketItem(payload: McpMarketPayload): Promise<number | null> {
  if (MOCK_ENABLED) return mockCreateMcp(payload)

  const data = await request<{ insertId?: number | string }>({
    url: `${BASE}/add`,
    method: 'post',
    data: payload,
  })
  const insertId = Number(data?.insertId)
  return Number.isFinite(insertId) && insertId > 0 ? insertId : null
}

export async function updateMcpMarketItem(
  id: number,
  payload: Partial<McpMarketPayload>,
): Promise<void> {
  if (MOCK_ENABLED) return mockUpdateMcp(id, payload)
  await request({ url: `${BASE}/update`, method: 'post', data: { ...payload, id } })
}

export async function updateMcpMarketStatus(id: number, status: '1' | '0'): Promise<void> {
  await updateMcpMarketItem(id, { status })
}

export async function removeMcpMarketItem(id: number): Promise<void> {
  if (MOCK_ENABLED) return mockRemoveMcp(id)
  await request({ url: `${BASE}/remove`, method: 'post', data: { id } })
}

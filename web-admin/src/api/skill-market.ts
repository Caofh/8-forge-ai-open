import { request } from '@/service/http'
import { MOCK_ENABLED } from '@/config'
import {
  mockCreateSkill,
  mockRemoveSkill,
  mockSkillList,
  mockUpdateSkill,
} from './mock'
import type {
  MarketListResult,
  SkillMarketItem,
  SkillMarketPayload,
} from '@/types/market'

/**
 * 插件市场（技能）接口。
 *
 * 对应服务端：服务端的 skillMarket 控制器
 *   GET  /8ForgeAi/skillMarket/get?id&skill_key&version&install_type&status&limit&page
 *   POST /8ForgeAi/skillMarket/add
 *   POST /8ForgeAi/skillMarket/update
 *   POST /8ForgeAi/skillMarket/remove
 *
 * 一个必须知道的事实：`get` 只接受 id / skill_key / version / install_type / status
 * 这几个**精确匹配**条件，没有关键词、没有模糊搜索，多传任何字段都会被
 * 「存在不允许的字段」整体拒绝。所以搜索 / 排序 / 翻页全部放在前端做
 * （见 views/skill-market/useSkillMarket.ts），这里只负责把数据一次拿全。
 */

const BASE = '/8ForgeAi/skillMarket'

/** 一次取回的最大条数：技能条数是「运营手工维护」级别（个位数到几十），足够 */
const FETCH_LIMIT = 500

export async function fetchSkillMarketList(): Promise<MarketListResult<SkillMarketItem>> {
  if (MOCK_ENABLED) return mockSkillList()

  const data = await request<MarketListResult<SkillMarketItem>>({
    url: `${BASE}/get`,
    method: 'get',
    params: { limit: FETCH_LIMIT, page: 1 },
  })
  return {
    list: Array.isArray(data?.list) ? data.list : [],
    total: Number(data?.total ?? 0),
  }
}

/**
 * 新增：skill_key 唯一，重复会返回「参数错误(skill_key已存在)」。
 *
 * 返回值是新记录的 insertId（接口 data 里就是 mysql 的 insert 结果）。
 * 拿不到 insertId 时返回 null —— 调用方据此回退成「重新拉一次列表」，
 * 而不是在本地伪造一个 id（伪造的 id 在下一次更新时会打到不存在的记录上）。
 */
export async function createSkillMarketItem(payload: SkillMarketPayload): Promise<number | null> {
  if (MOCK_ENABLED) return mockCreateSkill(payload)

  const data = await request<{ insertId?: number | string }>({
    url: `${BASE}/add`,
    method: 'post',
    data: payload,
  })
  const insertId = Number(data?.insertId)
  return Number.isFinite(insertId) && insertId > 0 ? insertId : null
}

export async function updateSkillMarketItem(
  id: number,
  payload: Partial<SkillMarketPayload>,
): Promise<void> {
  if (MOCK_ENABLED) return mockUpdateSkill(id, payload)
  await request({ url: `${BASE}/update`, method: 'post', data: { ...payload, id } })
}

/** 只切上架状态：update 支持局部更新，不必把整条记录回传 */
export async function updateSkillMarketStatus(id: number, status: '1' | '0'): Promise<void> {
  await updateSkillMarketItem(id, { status })
}

export async function removeSkillMarketItem(id: number): Promise<void> {
  if (MOCK_ENABLED) return mockRemoveSkill(id)
  await request({ url: `${BASE}/remove`, method: 'post', data: { id } })
}

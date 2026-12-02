import { AgentErrors } from '../../shared/agents/errors'
import { isReservedMcpServerId, mcpService, notifyMcpServersChanged } from './mcp-service'
import {
  MCP_MARKET_ITEM_NOT_FOUND,
  fetchMcpMarketItems,
  findCachedMcpMarketItem,
  resolveMcpMarketItem,
} from './online-mcp-market'
import type { McpMarketEntry, McpMarketItem, McpMarketMutationResult } from '../../shared/agents/mcp-market'

/**
 * 「插件市场 · MCP」：线上目录（`8ForgeAi_mcp_market`）+ 本机全局 MCP 配置的装配逻辑。
 *
 * 与「技能」最大的不同：**MCP 没有下载安装包这一步**。一条 MCP 记录本身就是一份完整配置
 * （type / command / args / url / headers / env / docUrl），「安装」= 把它写进
 * `agents/mcp-servers.json` 并置 `disabled: false`；「删除」= 从那份配置里摘掉这一条。
 * 因此这里既不需要解包，也不需要版本记录 —— 装没装完全取决于配置文件里有没有这个 id。
 *
 * 所有写操作都走 mcpService 现成的 upsertServer / deleteServer，复用它对
 * 内置服务保护、id 归一化、stdio 客户端缓存清理与摘要缓存失效的处理，
 * 不另写一份配置文件读写，避免两处规则不一致。
 */

const ERROR_ITEM_NOT_FOUND = MCP_MARKET_ITEM_NOT_FOUND
const ERROR_ID_RESERVED = AgentErrors.MCP_MARKET_ID_RESERVED
const ERROR_NOT_INSTALLED = AgentErrors.MCP_MARKET_NOT_INSTALLED

/** 当前全局 MCP 配置里的 id 集合（安装状态判定唯一依据）。 */
function installedServerIds(): Set<string> {
  return new Set(mcpService.listConfiguredServers().map((server) => server.id))
}

function toEntry(item: McpMarketItem, ids: Set<string>): McpMarketEntry {
  return { ...item, installed: ids.has(item.id) }
}

/**
 * 「停用 / 删除」时目录里可能已经没有这一条了（服务端下架）。
 *
 * 这时不能因为「接口里找不到」就拒绝操作 —— 用户本机装着，界面上还显示着它，
 * 他要的只是把这一条删掉。因此按 id 补一条最小信息，功能上只用到 id。
 */
function fallbackItem(id: string): McpMarketItem {
  return {
    id,
    name: id,
    description: '',
    usageGuide: '',
    type: 'stdio',
    command: '',
    args: [],
    url: '',
    headers: {},
    env: {},
    docUrl: '',
  }
}

/**
 * 拉取「MCP」tab 的完整列表：线上目录 + 本机安装状态。
 *
 * 顺序与内容完全由服务端决定（sort_num），客户端不再重排，也不追加本地条目：
 * 列表里出现的每一项都必须是「线上当前可装」的，否则用户点安装会拿到一个空壳。
 * 已安装但线上已下架的 MCP，仍然可以在「全局 MCP 服务」设置里启停 / 删除（那里读的是配置）。
 *
 * 拉取失败时带上 i18n key 与真实原因抛出：界面上要能区分「网络 / 服务端挂了」
 * （可以重试）与「本机状态读不出来」。
 */
export async function listMcpMarket(): Promise<McpMarketEntry[]> {
  let items: McpMarketItem[]
  try {
    items = await fetchMcpMarketItems()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${AgentErrors.MCP_MARKET_FETCH_FAILED}:${reason}`)
  }
  const ids = installedServerIds()
  return items.map((item) => toEntry(item, ids))
}

/**
 * 「安装」：把市场条目写进全局 MCP 配置并自动启用。
 *
 * 三个约束：
 *  1. 与系统内置 MCP 同名的 key 直接拒绝 —— 内置服务在配置里是受保护的（不可改名 / 删除），
 *     硬写进去只会在后续加载时被内置定义覆盖，等于「装了个看不见的东西」。
 *  2. 已存在同 id 的服务时是**覆盖**（用户装过的旧配置可能被市场更新过，重装应当拿到最新参数），
 *     并且强制 disabled: false —— 需求就是「安装后自动启用」。
 *  3. 安装完通知一次渲染层，设置页的「全局 MCP 服务」列表不必手动刷新。
 */
export async function installMcpMarketItemAsync(id: string): Promise<McpMarketMutationResult> {
  const key = id.trim()
  if (!key) throw new Error(ERROR_ITEM_NOT_FOUND)
  if (isReservedMcpServerId(key)) throw new Error(ERROR_ID_RESERVED)

  const item = await resolveMcpMarketItem(key)
  if (!item) throw new Error(ERROR_ITEM_NOT_FOUND)

  mcpService.upsertServer({
    id: item.id,
    name: item.name,
    type: item.type,
    docUrl: item.docUrl || undefined,
    command: item.command || undefined,
    args: item.args,
    url: item.url || undefined,
    headers: item.headers,
    env: item.env,
    disabled: false,
  })
  notifyMcpServersChanged()

  return { entry: toEntry(item, installedServerIds()) }
}

/**
 * 「删除」：把这一条从全局 MCP 配置里摘掉。
 *
 * 纯本地操作（不联网），因此是同步函数：删除该不该成功只看配置文件里有没有这个 id。
 * 名称 / 描述取自进程内缓存（用户刚在这个列表里点的删除，缓存必然命中），
 * 缓存没命中时按 id 兜底，不影响删除结果。
 */
export function uninstallMcpMarketItem(id: string): McpMarketMutationResult {
  const key = id.trim()
  if (!key) throw new Error(ERROR_ITEM_NOT_FOUND)
  if (isReservedMcpServerId(key)) throw new Error(ERROR_ID_RESERVED)

  const ids = installedServerIds()
  if (!ids.has(key)) throw new Error(ERROR_NOT_INSTALLED)

  const item = findCachedMcpMarketItem(key) ?? fallbackItem(key)

  mcpService.deleteServer(key)
  notifyMcpServersChanged()

  ids.delete(key)
  return { entry: toEntry(item, ids) }
}

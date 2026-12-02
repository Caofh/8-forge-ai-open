import type { McpTransportType } from './mcp-types'

/**
 * 「插件市场 · MCP」的数据契约。
 *
 * 目录本身**不在本地硬编码**：每次打开插件的「MCP」tab 都由主进程向线上接口拉一次
 * （见 electron/agents/online-mcp-market.ts，对应 服务端的 /8ForgeAi/mcpMarket/get）。
 * 上架 / 下架 / 改连接参数都只改表 `8ForgeAi_mcp_market`，不用发版。
 *
 * 每个条目的 `id` 就是安装后写进全局 MCP 配置（`agents/mcp-servers.json`）的 server id，
 * 因此服务端把它约束成小写字母 / 数字 / 连接符，客户端取到时还会再校验一遍。
 */
export interface McpMarketItem {
  /** 安装后的全局 MCP server id，对应服务端的 mcp_key */
  id: string
  /** 展示名称（同时写入 mcp-servers.json 的 name） */
  name: string
  /** 一句话说明，列表里直接展示 */
  description: string
  /**
   * 详细介绍（服务端 usage_guide 字段，Markdown）：「详情」弹窗里展示的简单介绍与使用方式。
   *
   * 与 description 的分工和技能完全一致：description 是列表里的一行摘要，
   * usageGuide 是点开详情才读的长文档。两者都随列表一次返回，点详情不再发请求。
   */
  usageGuide: string
  /** 连接方式 */
  type: McpTransportType
  /** stdio 启动命令，如 npx */
  command: string
  /** stdio 启动参数，如 ["-y", "howtocook-mcp"] */
  args: string[]
  /** http / sse 服务地址 */
  url: string
  /** http / sse 请求头 */
  headers: Record<string, string>
  /** stdio 环境变量（值可写 ${VAR} 引用进程环境，由主进程展开） */
  env: Record<string, string>
  /** 使用文档地址（同时写入 mcp-servers.json 的 docUrl） */
  docUrl: string
}

/**
 * 列表条目 + 本机安装状态。
 *
 * 只有 installed 一个状态位：与「技能」不同，MCP 没有「装了一半」「版本落后」这些中间态 ——
 * 装上就是 mcp-servers.json 里的一条记录，删掉就没了。启用 / 停用是设置页的事，
 * 市场里只关心「装没装」，按钮因此只有「安装」与「删除」两颗。
 */
export interface McpMarketEntry extends McpMarketItem {
  /** 全局 MCP 配置里已存在 id 为 `id` 的服务 */
  installed: boolean
}

/** 安装 / 删除的统一返回：最新条目（含安装状态） */
export interface McpMarketMutationResult {
  entry: McpMarketEntry
}

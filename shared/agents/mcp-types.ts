export type McpTransportType = 'stdio' | 'http' | 'sse'

export type McpServerStatus = 'unknown' | 'connected' | 'disabled' | 'error'

export interface McpServerConfig {
  id: string
  name: string
  type: McpTransportType
  /** MCP server usage documentation URL */
  docUrl?: string
  /** stdio transport command, e.g. npx */
  command?: string
  /** stdio transport args */
  args?: string[]
  /** remote HTTP/SSE endpoint */
  url?: string
  /** extra request headers for remote transports */
  headers?: Record<string, string>
  /** extra environment variables for stdio; values may reference ${VAR} from process env */
  env?: Record<string, string>
  /** legacy compatibility flag from imported mcpServers JSON */
  enabled?: boolean
  disabled?: boolean
  /** System-managed global server; editable in global settings but cannot be renamed or deleted. */
  builtIn?: boolean
  createdAt: string
  updatedAt: string
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpToolCatalogItem extends McpToolInfo {
  serverId: string
  serverName: string
}

export interface McpServerSummary {
  id: string
  name: string
  type: McpTransportType
  docUrl?: string
  disabled: boolean
  builtIn: boolean
  status: McpServerStatus
  commandLabel: string
  /** 编辑弹窗回填用：stdio 的 command / args，remote 的 url / headers */
  command?: string
  args?: string[]
  url?: string
  headers?: Record<string, string>
  /** stdio 服务的真实环境变量，编辑弹窗必须回填，否则保存会用空对象覆盖 */
  env?: Record<string, string>
  toolCount: number
  tools: McpToolInfo[]
  error?: string
  updatedAt: string
}

export interface McpImportOptions {
  mode?: 'merge' | 'replace'
  /** Extra usage documentation URL, stored outside imported mcpServers JSON */
  docUrl?: string
}

export interface McpImportResult {
  servers: McpServerSummary[]
  importedCount: number
}

export interface McpServerUpdatePayload {
  id?: string
  name: string
  type: McpTransportType
  docUrl?: string
  command?: string
  args?: string[]
  url?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  disabled?: boolean
}

export interface McpCallToolPayload {
  server: string
  tool: string
  arguments?: Record<string, unknown>
  /** 项目级 MCP 调用所属项目；未提供时使用全局 MCP */
  projectId?: string
  /** MCP stdio 服务启动时使用的当前项目根路径 */
  workspaceRoot?: string
}

export function createMcpServerConfig(
  overrides: Partial<McpServerConfig> = {},
): McpServerConfig {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    name: '',
    type: 'stdio',
    args: [],
    env: {},
    headers: {},
    disabled: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

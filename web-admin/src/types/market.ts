/**
 * 与服务端的数据结构一一对应。
 *
 * 命名保持线上的下划线风格（skill_key / mcp_key …），不做驼峰转换：
 * 接口入参是**白名单**校验的，多一个字段、少一个字段都会被整体拒绝
 * （服务端/服务端对应控制器 的 validateAndPick），
 * 两边用同一套字段名，出问题时对着表结构就能直接查。
 */

/** 上架状态：'1' 上架（客户端可见）/ '0' 下架 */
export type MarketStatus = '1' | '0'

/** 技能安装方式：zip 下载 zip 包解包安装；cmd 执行安装指令 */
export type SkillInstallType = 'zip' | 'cmd'

/** MCP 连接方式 */
export type McpTransportType = 'stdio' | 'http' | 'sse'

/** 插件市场 · 技能（表 8ForgeAi_skill_market） */
export interface SkillMarketItem {
  id: number
  skill_key: string
  skill_name: string
  skill_desc: string
  /** 使用方式 / 示例（Markdown），客户端「详情」弹窗正文 */
  usage_guide: string
  /** zip 方式为安装包地址；cmd 方式为该技能的文档 url（可为空） */
  download_url: string
  install_type: SkillInstallType
  /** 仅 install_type=cmd 使用，如 `npx dashi-ppt-skill@latest --dir {dir}` */
  install_command: string
  /**
   * 主入口路径（相对 skill 目录），默认 `SKILL.md`。
   *
   * 第三方来源的 skill 主入口不一定在根目录（如 `project/deck/SKILL.md`），
   * 客户端安装后按这一列把 SKILL.md 的位置记进 `agents/skills/.skill-entries.json`，
   * 之后列表 / 详情 / 注入提示都读那一份。空串按默认值处理。
   */
  entry_path: string
  version: string
  sort_num: number
  status: MarketStatus
  create_time?: string
  update_time?: string
}

/** 新增 / 编辑技能时提交的载荷（id 只在编辑时出现） */
export interface SkillMarketPayload {
  skill_key: string
  skill_name: string
  skill_desc: string
  usage_guide: string
  download_url: string
  install_type: SkillInstallType
  install_command: string
  entry_path: string
  version: string
  sort_num: number
  status: MarketStatus
}

/** 插件市场 · MCP（表 8ForgeAi_mcp_market） */
export interface McpMarketItem {
  id: number
  mcp_key: string
  mcp_name: string
  mcp_desc: string
  usage_guide: string
  type: McpTransportType
  /** stdio 启动命令，如 npx */
  command: string
  /** stdio 启动参数（接口已把库里的 JSON 文本解析成数组） */
  args: string[]
  /** http / sse 服务地址 */
  url: string
  /** http / sse 请求头（接口已解析成对象） */
  headers: Record<string, string>
  /** stdio 环境变量，值可写 ${VAR} 引用客户端进程环境 */
  env: Record<string, string>
  doc_url: string
  sort_num: number
  status: MarketStatus
  create_time?: string
  update_time?: string
}

export interface McpMarketPayload {
  mcp_key: string
  mcp_name: string
  mcp_desc: string
  usage_guide: string
  type: McpTransportType
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  doc_url: string
  sort_num: number
  status: MarketStatus
}

/** 列表接口的返回结构 */
export interface MarketListResult<T> {
  list: T[]
  total: number
}

/** GET /tpCli/user/getUserInfo 返回的当前登录用户 */
export interface AdminUser {
  uid?: number | string
  email?: string
  phone?: string
  nickname?: string
  avatar?: string
  /** '1' 超级管理员；'2' 普通用户（服务端以字符串存储） */
  role?: string | number
  status?: string | number
  create_time?: string
  update_time?: string
}

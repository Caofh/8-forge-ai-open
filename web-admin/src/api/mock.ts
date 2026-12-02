import type {
  MarketListResult,
  McpMarketItem,
  McpMarketPayload,
  SkillMarketItem,
  SkillMarketPayload,
} from '@/types/market'
import { MOCK_ROLE } from '@/config'

/**
 * 本地 mock 数据源（仅 `VITE_ADMIN_MOCK=true` 时启用）。
 *
 * 存在的意义：这个后台唯一的鉴权方式是「用真实账号过一遍 SSO + 服务端校验 role=1」，
 * 在没有可用账号 / 不方便动线上数据的情况下，光看界面就没辙了。
 * 打开 mock 后，登录态、列表、增删改全在内存里完成，**一个请求都不会发出去**。
 *
 * 也用来预览「非超管」的拦截页：VITE_ADMIN_MOCK=true VITE_ADMIN_MOCK_ROLE=2 pnpm dev
 */

let seq = 100

const nowText = () => new Date().toISOString().slice(0, 19).replace('T', ' ')

const skillRows: SkillMarketItem[] = [
  {
    id: 1,
    skill_key: 'feishu-send-message',
    skill_name: '飞书消息发送',
    skill_desc: '在 Mac 飞书里自动发消息：固定窗口 + 坐标点击，发送前校验会话标题，结束自动还原窗口。',
    usage_guide: '## 能做什么\n\n在 Mac 飞书里自动发消息，单条约 7 秒。\n\n## 使用方式\n\n- `给张三发飞书消息：明天上午十点开评审会`\n- `给「测试群」发飞书：构建已通过`\n',
    download_url: 'https://your-domain.example.com/resource/skills/feishu-send-message.zip',
    install_type: 'zip',
    install_command: '',
    entry_path: 'SKILL.md',
    version: '1.2.0',
    sort_num: 1,
    status: '1',
    create_time: '2026-10-01 10:00:00',
    update_time: '2026-11-01 12:00:00',
  },
  {
    id: 2,
    skill_key: 'dashi-ppt',
    skill_name: 'Dashi PPT',
    skill_desc: '按预置视觉主题生成可离线打开、可在浏览器编辑的 HTML 演示，支持导出 PPTX / PDF。',
    usage_guide: '## 能做什么\n\n生成横向翻页的 HTML 演示，可导出 PPTX。\n\n## 使用方式\n\n`帮我做一个 8 页的产品介绍 PPT`\n',
    download_url: 'https://github.com/chuspeeism/dashi-ppt-skill',
    install_type: 'cmd',
    install_command: 'npx dashi-ppt-skill@latest --dir {dir}',
    // dashi-ppt 的入口在包内子目录里，正是「主入口可配置」要解决的场景
    entry_path: 'project/deck/SKILL.md',
    version: '0.4.5',
    sort_num: 3,
    status: '1',
    create_time: '2026-10-20 09:30:00',
    update_time: '2026-11-10 15:20:00',
  },
]

const mcpRows: McpMarketItem[] = [
  {
    id: 1,
    mcp_key: 'howtocook-mcp',
    mcp_name: 'howtocook-mcp',
    mcp_desc: '程序员做饭指南：按分类查菜谱、按人数推荐菜品、生成一周膳食计划与购物清单。',
    usage_guide: '## 能做什么\n\n一个做饭知识库。\n\n## 使用方式\n\n- `帮我查一下「红烧肉」的做法`\n',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'howtocook-mcp'],
    url: '',
    headers: {},
    env: {},
    doc_url: 'https://mcp.so/zh/servers/howtocook-mcp',
    sort_num: 1,
    status: '1',
    create_time: '2026-10-01 10:00:00',
    update_time: '2026-11-01 12:00:00',
  },
  {
    id: 2,
    mcp_key: 'puppeteer',
    mcp_name: 'puppeteer',
    mcp_desc: '浏览器自动化：打开网页、截图、点击、填表、执行 JS。',
    usage_guide: '## 能做什么\n\n给 Agent 一个真实浏览器。\n\n## 使用方式\n\n- `打开 example.com，把首屏截图给我`\n',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    url: '',
    headers: {},
    env: {},
    doc_url: 'https://mcp.so/zh/servers/puppeteer',
    sort_num: 2,
    status: '1',
    create_time: '2026-10-01 10:00:00',
    update_time: '2026-11-01 12:00:00',
  },
]

export const mockUser = {
  uid: 1,
  email: 'admin@example.com',
  nickname: '超级管理员（mock）',
  role: MOCK_ROLE,
  status: '1',
  create_time: '2026-01-01 00:00:00',
}

export function mockSkillList(): MarketListResult<SkillMarketItem> {
  return { list: skillRows.map((row) => ({ ...row })), total: skillRows.length }
}

export function mockCreateSkill(payload: SkillMarketPayload): number {
  if (skillRows.some((row) => row.skill_key === payload.skill_key)) {
    throw new Error('参数错误(skill_key已存在)')
  }
  const now = nowText()
  const id = ++seq
  skillRows.push({ ...payload, id, create_time: now, update_time: now })
  return id
}

export function mockUpdateSkill(id: number, payload: Partial<SkillMarketPayload>): void {
  const target = skillRows.find((row) => row.id === id)
  if (!target) throw new Error('记录不存在')
  Object.assign(target, payload, { update_time: nowText() })
}

export function mockRemoveSkill(id: number): void {
  const index = skillRows.findIndex((row) => row.id === id)
  if (index >= 0) skillRows.splice(index, 1)
}

export function mockMcpList(): MarketListResult<McpMarketItem> {
  return { list: mcpRows.map((row) => ({ ...row })), total: mcpRows.length }
}

export function mockCreateMcp(payload: McpMarketPayload): number {
  if (mcpRows.some((row) => row.mcp_key === payload.mcp_key)) {
    throw new Error('参数错误(mcp_key已存在)')
  }
  const now = nowText()
  const id = ++seq
  mcpRows.push({ ...payload, id, create_time: now, update_time: now })
  return id
}

export function mockUpdateMcp(id: number, payload: Partial<McpMarketPayload>): void {
  const target = mcpRows.find((row) => row.id === id)
  if (!target) throw new Error('记录不存在')
  Object.assign(target, payload, { update_time: nowText() })
}

export function mockRemoveMcp(id: number): void {
  const index = mcpRows.findIndex((row) => row.id === id)
  if (index >= 0) mcpRows.splice(index, 1)
}

import { OPENAI_AGENT_TOOLS } from '../agents/tools'

export interface WorkflowAgentToolOption {
  name: string
  description: string
  defaultArguments: Record<string, unknown>
}

/**
 * 不出现在工作流「工具」节点下拉里的内置工具。
 *
 * ── `run_workflow` 为什么**不在**名单里（2026-10-27 放开）─────────────────
 * 工具节点可以把**另一条已保存的工作流**当成一个工具来调用，结束节点的 finalValue 通过
 * `resultValue` 交给下游（下游用 `{{last.resultValue}}` 引用）。环由执行器兜底：
 * `electron/agents/tools/workflow-invoke.ts` 用 AsyncLocalStorage 记调用栈，
 * 同一条工作流在一次调用链里只跑一次，配成环也只会得到一句「已运行过」的提示，
 * 不会真的无限递归。
 *
 * 名单里剩下的是**只有主进程窗口上下文才有意义**的工具（webview / sidebar / 终端回读 ）：
 * 工作流在后台跑，没有「当前活动的 webview」这种东西，配进去只会静默失败。
 *
 * ── 工作流 / 定时任务「管理型」工具为什么也不在名单里（2026-10-28）───────────
 * `create/update/read/delete_workflow`、`create/update/delete_scheduled_task` 改的是
 * 工作流库与定时任务库本身：在工作流里再建 / 改 / 删工作流，等于让一条流程去改写自己
 * 或别的流程（`delete_workflow` 甚至能删掉正在运行的那一条），收益远小于风险。
 * 这类「AI 替用户操作模块」的能力只留给 Ai-agent 对话，工作流里不提供选项。
 */
export const WORKFLOW_AGENT_TOOL_BLACKLIST = new Set([
  'webview_snapshot',
  'webview_eval',
  'webview_click',
  'webview_type',
  'webview_console',
  'terminal_snapshot',
  'terminal_write',
  'sidebar_control',
  'sidebar_open_terminal',
  'sidebar_open_subconversation',
  'sidebar_open_browser',
  'sidebar_open_file_parser',
  'update_project_memory',
  // 项目基本信息：读的是「当前会话绑定的项目」。工作流在后台以 ~ 为工作目录运行，
  // 没有项目归属，配进画布只会稳定返回 ok=false，因此不提供这个选项。
  'read_project_info',
  // ask-me：提问卡片要挂在会话消息流里，而工作流在后台运行、没有会话也没有窗口。
  // 放进去只会稳定得到「未作答（不可用）」，索性不给这个选项。
  'ask-me',
  // 工作流库的增 / 删 / 改：只给 Ai-agent 对话用，工作流画布里不提供
  'create_workflow',
  'update_workflow',
  'delete_workflow',
  // 定时任务库的增 / 删 / 改：同上，避免一条流程去改别的流程 / 任务
  // （`read_scheduled_task` 只是读，保留在工作流里可用）
  'create_scheduled_task',
  'update_scheduled_task',
  'delete_scheduled_task',
])

function defaultArgumentsForTool(name: string): Record<string, unknown> {
  switch (name) {
    case 'run_command':
      return { command: 'pwd' }
    case 'open_terminal':
      // autoClose 默认即 false，这里不写进默认参数，避免首次选择时带出无意义的字段
      return { command: 'pwd', title: '当前目录' }
    case 'web_search':
      return { query: '' }
    case 'mcp_call_tool':
      return {}
    case 'read_file':
      return { path: '' }
    case 'search_replace':
      return { path: '', old_string: '', new_string: '' }
    case 'write_file':
      return { path: '', content: '' }
    case 'terminal_snapshot':
      return { lines: 120, includeHistory: true }
    case 'terminal_write':
      return { text: '', pressEnter: true, waitAfterMs: 150 }
    case 'run_javascript':
      return { code: 'console.log("Hello from JavaScript")' }
    case 'run_workflow':
      // 名字留空、入参留空对象：用户在画布上选完工具后，从「工作流」下拉挑一条目标工作流。
      return { workflow: '', input: {} }
    case 'create_workflow':
      // 只留名称：具体图由节点里的参数或上游引用给出，空 nodes 时就是「开始 → 结束」。
      return { name: '' }
    case 'update_workflow':
      return { workflow: '' }
    case 'read_workflow':
      // 名字留空即返回目录，先看目录再挑一条是更常见的用法。
      return {}
    case 'delete_workflow':
      return { workflow: '' }
    case 'read_data_record':
      // 名字留空：内容由用户在「重要数据」面板里维护，节点里只需挑一条。
      return { name: '' }
    case 'create_scheduled_task':
      // 名称 / 时间 / 推送内容都留空，由节点参数或上游引用给出。
      return { name: '', schedule: '', actionType: 'push', content: '' }
    case 'update_scheduled_task':
      return { task: '' }
    case 'read_scheduled_task':
      // 名字留空即返回全部任务，先看列表再挑一条是更常见的用法。
      return {}
    case 'delete_scheduled_task':
      return { task: '' }
    case 'create_document':
      // 标题 / 正文留空，由节点里的参数或上游引用（如 {{last.result}}）给出。
      return { title: '', content: '' }
    case 'update_document':
      return { document: '' }
    case 'read_document':
      // 文档留空即返回整个文档库目录，先看目录再挑一篇是更常见的用法。
      return {}
    case 'delete_document':
      return { document: '' }
    default:
      return {}
  }
}

export const WORKFLOW_AGENT_TOOLS: WorkflowAgentToolOption[] = OPENAI_AGENT_TOOLS
  .filter((tool) => !WORKFLOW_AGENT_TOOL_BLACKLIST.has(tool.function.name))
  .map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    defaultArguments: defaultArgumentsForTool(tool.function.name),
  }))

export function getWorkflowAgentTool(name: string) {
  return WORKFLOW_AGENT_TOOLS.find((tool) => tool.name === name)
}

export function formatDefaultToolArguments(name: string) {
  const defaults = getWorkflowAgentTool(name)?.defaultArguments ?? {}
  return JSON.stringify(defaults, null, 2)
}

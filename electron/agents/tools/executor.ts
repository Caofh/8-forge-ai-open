import path from 'node:path'
import type { ToolRun } from '../../../shared/agents/types'
import { baiduSearch } from './baidu-search'
import { getAgentProjectContext } from '../project-context'
import { readProjectFile, readProjectFileAttachment, searchReplaceProjectFile, writeProjectFile } from './file-tools'
import { formatRunCommandResult, openMacTerminal, runCommand } from './shell'
import { executeJsScript } from './js-executor'
import { callWebviewControlTool } from './webview-control'
import { callTerminalControlTool } from './terminal-control'
import { callSidebarControlTool } from './sidebar-control'
import { mcpService } from '../mcp-service'
import { listProjects, setProjectMemory } from '../project-storage'
import { readProjectInfoForAgent } from './project-info'
import { repairWindowsBackslashJson } from '../../app/platform/windows-json-args'
import { findDataRecord, listAgentDataRecordCatalog, searchDataRecordCandidates } from '../data-record-storage'
import { invokeWorkflowByQuery } from './workflow-invoke'
import {
  createWorkflowForAgent,
  deleteWorkflowForAgent,
  readWorkflowForAgent,
  updateWorkflowForAgent,
} from './workflow-manage'
import {
  createDocumentForAgent,
  deleteDocumentForAgent,
  readDocumentForAgent,
  updateDocumentForAgent,
} from './document-tools'
import type { DocumentOrigin } from '../../../shared/documents/types'
import { AGENT_ASK_TOOL_NAME, formatAgentAskAnswer, normalizeAgentAskRequest } from '../../../shared/agents/ask-user'
import { requestAgentAsk } from '../ask-user'
import {
  createScheduledTaskForAgent,
  deleteScheduledTaskForAgent,
  readScheduledTasksForAgent,
  updateScheduledTaskForAgent,
} from './scheduled-task-manage'

function projectIdForRoot(workspaceRoot?: string) {
  const root = workspaceRoot?.trim()
  if (!root) return ''
  const resolved = path.resolve(root)
  return listProjects().find((project) => project.rootPath && path.resolve(project.rootPath) === resolved)?.id ?? ''
}

/**
 * 「AI 建的这篇文档来自哪个会话」。
 *
 * 与「沉淀技术文档」写进 `documents.origin_*` 的是同一条信息（详情弹窗显示
 * 「项目名 - 会话名」）。两列必须同时有值，缺一个就返回 undefined ——
 * 只写一半只会在详情里留下一行对不上的名字，不如当作「不是沉淀来的」。
 */
function documentOriginForAgent(
  workspaceRoot?: string,
  threadId?: string,
): DocumentOrigin | undefined {
  const sessionId = threadId?.trim() ?? ''
  const projectId = projectIdForRoot(workspaceRoot)
  if (!sessionId || !projectId) return undefined
  return { projectId, sessionId }
}

export interface AgentToolExecutionContext {
  /** Thread that initiated this tool call. Used to keep renderer-side tools bound to the originating chat. */
  threadId?: string
  /** 本回合 id：运行时事件带上它，渲染层才能把卡片挂到「这一轮」而不是整条会话上。 */
  turnId?: string
  /**
   * 本次工具调用的 id。
   *
   * `ask-me` 用它当提问的 id：渲染层拿这个 id 回包，主进程据此找到「正在等的那一次
   * 调用」并把答案交回去。同一轮里可以出现多张卡片，靠它才不会串台。其余工具用不到。
   */
  toolCallId?: string
}

export async function executeAgentTool(
  name: string,
  rawArgs: string,
  workspaceRoot?: string,
  signal?: AbortSignal,
  executionContext?: AgentToolExecutionContext,
): Promise<string> {
  let args: Record<string, unknown> = {}
  try {
    args = rawArgs ? JSON.parse(rawArgs) as Record<string, unknown> : {}
  } catch {
    /**
     * Windows 上路径写反斜杠会让整段 JSON 非法（`"cd C:\Users"` 里的 `\U`
     * 不是合法转义）。这种情况用户看到的只是「命令为空」，完全联想不到是转义问题，
     * 因此先尝试修复一次；macOS 上该函数永远返回 null，行为与改动前一致。
     */
    const repaired = repairWindowsBackslashJson(rawArgs)
    if (repaired) {
      try {
        args = JSON.parse(repaired) as Record<string, unknown>
      } catch {
        args = {}
      }
    } else {
      args = {}
    }
  }

  switch (name) {
    case 'update_project_memory': {
      const projectId = projectIdForRoot(workspaceRoot)
      if (!projectId) return 'Error: current project is unavailable'
      const memory = String(args.memory ?? '')
      const project = setProjectMemory(projectId, memory)
      return JSON.stringify({
        ok: true,
        memory: project.memory ?? '',
        message: 'Project long-term memory updated.',
      })
    }
    /**
     * 当前项目「基本信息」：编辑项目弹窗里的项目名称 / git地址 / 详细描述。
     *
     * 与 `update_project_memory` 同一套项目定位（按会话工作目录反查）。
     * 弹窗里的「项目路径」有意不返回 —— 它属于会话工作目录，系统提示词里已有。
     */
    case 'read_project_info':
      return readProjectInfoForAgent(workspaceRoot)
    case 'run_command': {
      const command = String(args.command ?? '')
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      const result = await runCommand(command, shellDefaultCwd, signal)
      return formatRunCommandResult(command, result)
    }
    case 'open_terminal': {
      const command = String(args.command ?? 'pwd')
      const autoCloseValue = args.autoClose ?? args.auto_close ?? args.closeWhenDone ?? args.close_when_done ?? args.runThenClose ?? args.run_then_close
      const autoClose = autoCloseValue === true
        || autoCloseValue === 1
        || (typeof autoCloseValue === 'string' && ['true', '1', 'yes', 'on'].includes(autoCloseValue.trim().toLowerCase()))
      const waitValue = args.waitForClose ?? args.wait_for_close ?? args.waitTerminal ?? args.wait_terminal ?? args.waitForTerminal ?? args.wait_for_terminal
      const waitForClose = waitValue === undefined
        ? true
        : waitValue === true
          || waitValue === 1
          || (typeof waitValue === 'string' && ['true', '1', 'yes', 'on'].includes(waitValue.trim().toLowerCase()))
      const title = typeof args.title === 'string' ? args.title : undefined
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      return await openMacTerminal(command, shellDefaultCwd, signal, {
        autoClose,
        waitForClose,
        title,
      })
    }
    case 'web_search':
    case 'baidu_search': {
      const query = String(args.query ?? '')
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      return await baiduSearch(query, limit, signal)
    }
    case 'read_file': {
      const filePath = String(args.path ?? args.file_path ?? '')
      // 模型可能把数字写成字符串（"offset": "120"），统一转成数字；NaN 交给下层按默认值处理。
      const offset = typeof args.offset === 'number'
        ? args.offset
        : typeof args.offset === 'string'
          ? Number(args.offset)
          : undefined
      const limit = typeof args.limit === 'number'
        ? args.limit
        : typeof args.lines === 'number'
          ? args.lines
          : typeof args.limit === 'string'
            ? Number(args.limit)
            : undefined
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      return readProjectFile(shellDefaultCwd, filePath, { offset, limit })
    }
    case 'write_file':
    case 'write': {
      const filePath = String(args.path ?? args.file_path ?? '')
      const content = String(args.content ?? '')
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      return writeProjectFile(shellDefaultCwd, filePath, content)
    }
    case 'search_replace':
    case 'edit_file':
    case 'edit': {
      const filePath = String(args.path ?? args.file_path ?? '')
      const oldString = String(
        args.old_string ?? args.oldString ?? args.oldText ?? '',
      )
      const newString = String(
        args.new_string ?? args.newString ?? args.newText ?? '',
      )
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      return searchReplaceProjectFile(shellDefaultCwd, filePath, oldString, newString)
    }
    case 'mcp_call_tool':
    case 'mcp': {
      const server = String(args.server ?? args.serverId ?? args.serverName ?? '')
      const tool = String(args.tool ?? args.toolName ?? args.name ?? '')
      const toolArguments = (
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? args.arguments
          : args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? args.args
            : {}
      ) as Record<string, unknown>
      if (!server.trim()) return 'Error: MCP server is required'
      if (!tool.trim()) return 'Error: MCP tool is required'
      const { shellDefaultCwd } = getAgentProjectContext(workspaceRoot)
      return await mcpService.callTool({
        server,
        tool,
        arguments: toolArguments,
        projectId: mcpService.getProjectIdByRoot(workspaceRoot) || undefined,
        workspaceRoot: shellDefaultCwd,
      })
    }
    /**
     * 调用用户已保存的工作流。
     *
     * 与「用 /工作流 引入一条工作流」达到同一个效果：那次是模型照着摘要自己重放步骤，
     * 这里是直接把工作流交给执行器跑一遍 —— 节点、条件、循环全部按画布上的定义执行。
     *
     * 模型只需要一段可读的结果文本；工作流画布的工具节点走的是同一个实现
     * （`workflow-invoke`），但它要的是结构化 final，好作为 `resultValue` 交给下游。
     */
    case 'run_workflow': {
      const result = await invokeWorkflowByQuery(rawArgs, { signal })
      return result.text
    }
    /**
     * 工作流库的增 / 删 / 改 / 读。
     *
     * 与 `run_workflow` 同一族：模型直接操作「用户已保存的工作流」，不必让用户
     * 手动画一遍图。四个工具在 `workflow-manage` 里，共用一个「按名字或 id 定位」的实现。
     */
    case 'create_workflow':
      return createWorkflowForAgent(rawArgs)
    case 'update_workflow':
      return updateWorkflowForAgent(rawArgs)
    case 'read_workflow':
      return readWorkflowForAgent(rawArgs)
    case 'delete_workflow':
      return deleteWorkflowForAgent(rawArgs)
    /**
     * 定时任务的增 / 删 / 改 / 读。
     *
     * 「创建一个定时任务，每天10:00提醒我喝水」不再需要用户自己打开弹窗手填，
     * 模型直接把这句话落成一条真实任务。四个工具在 `scheduled-task-manage` 里，
     * 共用一个「按名字或 id 定位」的实现，时间写法的合法性交给调度器自己判断。
     */
    case 'create_scheduled_task':
      return await createScheduledTaskForAgent(rawArgs)
    case 'update_scheduled_task':
      return await updateScheduledTaskForAgent(rawArgs)
    case 'read_scheduled_task':
      return await readScheduledTasksForAgent(rawArgs)
    case 'delete_scheduled_task':
      return await deleteScheduledTaskForAgent(rawArgs)
    /**
     * 「文档-写作」的增 / 删 / 改 / 读。
     *
     * 「创建一篇文档，内容：如何做好一个IT程序员」这类话直接落成文档模块里的真实文档，
     * 不必让用户自己切到文档模块手动新建再粘贴。四个工具在 `document-tools` 里：
     * 正文存在文档库（SQLite），模型的 read_file / write_file 碰不到它，
     * 因此这里给的就是文档模块自己的那条写库路径。
     *
     * `origin` 只在能定位到当前项目与会话时注入：详情弹窗据此显示「项目名 - 会话名」，
     * 与「沉淀技术文档」建出来的文档同款；拿不到就当作手建，两列为空。
     */
    case 'create_document':
      return createDocumentForAgent(rawArgs, documentOriginForAgent(workspaceRoot, executionContext?.threadId))
    case 'update_document':
      return updateDocumentForAgent(rawArgs)
    case 'read_document':
      return readDocumentForAgent(rawArgs)
    case 'delete_document':
      return deleteDocumentForAgent(rawArgs)
    case 'webview_eval':
    case 'webview_click':
    case 'webview_type':
    case 'webview_snapshot':
    case 'webview_console': {
      return await callWebviewControlTool(name, args, signal)
    }
    case 'terminal_snapshot':
    case 'terminal_write': {
      return await callTerminalControlTool(name, args, signal)
    }
    case 'sidebar_control':
    case 'sidebar_open_terminal':
    case 'sidebar_open_subconversation':
    case 'sidebar_open_browser':
    case 'sidebar_open_file_parser': {
      const action = name === 'sidebar_control' ? String(args.action ?? '') : name.slice('sidebar_'.length)
      const controlArgs = {
        ...args,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(executionContext?.threadId ? { targetThreadId: executionContext.threadId } : {}),
      }
      delete controlArgs.action
      if (action === 'open_file_parser') {
        const filePath = String(controlArgs.path ?? controlArgs.filePath ?? '').trim()
        if (!filePath) return 'Error: path is required'
        const root = String(controlArgs.workspaceRoot ?? '').trim()
        if (!root) return 'Error: workspace root is required'
        // 统一 path/filePath 两种参数名，避免模型使用 filePath 时 UI 丢失原始路径。
        controlArgs.path = filePath
        controlArgs.filePath = filePath
        controlArgs.attachment = readProjectFileAttachment(root, filePath)
      }
      return await callSidebarControlTool(action, controlArgs, signal)
    }
    case 'read_data_record': {
      const id = String(args.id ?? '').trim()
      const name = String(args.name ?? '').trim()
      const query = id || name
      // 名字留空时不给报错，直接把目录交给模型：它多半是「知道要什么数据、还不知道记录叫什么」，
      // 先看目录再按语义挑一条，比让用户重问一遍更省事。
      if (!query) {
        const catalog = listAgentDataRecordCatalog()
        return JSON.stringify({
          ok: false,
          error: 'name or id is required',
          hint: '按语义从 catalog 里挑一条，用它的 name 或 id 再调用一次 read_data_record。',
          catalog,
        })
      }
      const record = findDataRecord(query)
      if (!record) {
        // 没猜中名字时返回候选（不含正文），让模型照着真实名称再试一次。
        const candidates = searchDataRecordCandidates(query)
        return JSON.stringify({
          ok: false,
          error: `未找到重要数据「${query}」`,
          hint: candidates.length
            ? '名称没对上，请从 candidates 里选一条，用它的 name 或 id 重新调用。'
            : '没有名称或说明匹配的记录，可从 catalog 里按语义挑选，或告知用户该数据尚未保存。',
          candidates,
          catalog: candidates.length ? undefined : listAgentDataRecordCatalog(),
        })
      }
      return JSON.stringify({
        ok: true,
        name: record.name,
        kind: record.kind,
        language: record.language,
        description: record.description,
        content: record.content,
        updatedAt: record.updatedAt,
      })
    }
    case 'run_javascript': {
      const code = String(args.code ?? '')
      if (!code.trim()) return 'Error: code is empty'
      return executeJsScript(code, {
        item: args.item,
        input: args.input as Record<string, unknown> | undefined,
        last: args.last as Record<string, unknown> | undefined,
        variables: args.variables as Record<string, unknown> | undefined,
      })
    }
    /**
     * ask-me：把问题渲染成一张卡片，**阻塞**到用户作答为止。
     *
     * 与审批框是两条独立链路：审批框由信任级别触发（问的是「准不准」），
     * 这个由模型自己决定要问（问的是「你选哪个」），并且答案会作为一个正常的
     * 工具结果回到同一轮的工具循环里 —— 模型拿着答案继续往下做，不需要用户
     * 重新组织一句话、也不需要重启一回合。
     *
     * 参数不合法时返回一条 `Error:` 而不是抛错：模型据此能自己修正重试，
     * 而抛错会直接中断整轮工具循环，把一个「字段名写错」的小问题放大成失败。
     */
    case AGENT_ASK_TOOL_NAME: {
      const request = normalizeAgentAskRequest(args, executionContext?.toolCallId ?? crypto.randomUUID())
      if (!request) {
        return 'Error: question is required (string). Pass { "question": "...", "options": [{ "label": "..." }] } and try again.'
      }
      const answer = await requestAgentAsk({
        threadId: executionContext?.threadId,
        turnId: executionContext?.turnId,
        toolCallId: executionContext?.toolCallId,
        request,
        signal,
      })
      return formatAgentAskAnswer(answer)
    }
    default:
      return `Unknown tool: ${name}`
  }
}

export function toToolRun(name: string, rawArgs: string, output: string): ToolRun {
  return { name, input: rawArgs || '{}', output }
}

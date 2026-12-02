import { AsyncLocalStorage } from 'node:async_hooks'
import { findWorkflowForAgent, listAgentWorkflowCatalog } from '../../workflow/catalog'
import { formatWorkflowRunForAgent, getWorkflowRunResultValue } from '../../../shared/workflow/run-summary'
import { formatWorkflowError } from '../../../shared/workflow/errors'
import type { WorkflowDefinition, WorkflowRun } from '../../../shared/workflow/types'

/**
 * 「调用一条已保存的工作流」的唯一实现。
 *
 * 两个调用方，语义完全一样，只是拿结果的方式不同：
 *   1. Ai-agent 的内置工具 `run_workflow` —— 模型只读文本，所以要带状态与节点明细；
 *   2. 工作流画布上的**工具节点**（toolName = `run_workflow`）—— 它要把子工作流的
 *      结束节点 final 作为 `resultValue` 交给下游，下游用 `{{last.resultValue}}` 引用。
 *      给下游一段「status = completed / 各节点…」的报表是没有意义的，所以这里把
 *      final 结构化返回，文本只作为失败时的兜底。
 *
 * ── 为什么 service 用动态 import ────────────────────────────────────────────
 * `workflow/executor` 反过来 import 了 `agents/tools/executor`（工具节点要执行内置工具），
 * 静态 import `workflow/service` 会形成循环依赖，模块初始化顺序一变就出现 `undefined`。
 * 工具真正被调用时才加载，环自然断掉；catalog / run-summary / errors 只依赖 shared，可静态引入。
 */

/**
 * `run_workflow` 的调用栈（工作流 id）。
 *
 * A 的工具节点调 B、B 的工具节点又调 A 会无限递归（A 调 A 更直接）。栈放在
 * AsyncLocalStorage 而不是模块级变量：两个会话并发跑工作流时，后者会把前者的栈
 * 覆盖掉，递归判断就失效了。上下文沿 await 链自动传递，因此子工作流内部发起的
 * 调用能看到父级的栈。
 *
 * 压栈的位置在**执行器入口**（`runWithWorkflowScope`，见 workflow/executor），
 * 而不是在这里 —— 只有这样，「节点调用自己」才会在第一次就被挡住；若在发起调用时
 * 才压栈，自调用会先完整跑一遍再在第二层被拦下，那一次的真实副作用已经发生了。
 */
const workflowCallStack = new AsyncLocalStorage<string[]>()

/** 把「即将运行的这条工作流」压进调用栈，内部的嵌套调用据此判断环 */
export function runWithWorkflowScope<T>(workflowId: string, fn: () => Promise<T>): Promise<T> {
  const stack = workflowCallStack.getStore() ?? []
  return workflowCallStack.run([...stack, workflowId], fn)
}

/** 这条工作流是否已在当前调用链里（是则说明配成了环） */
export function isWorkflowInCallStack(workflowId: string): boolean {
  return (workflowCallStack.getStore() ?? []).includes(workflowId)
}

export interface WorkflowInvokeOptions {
  /** 调用方的中止信号：用户点「停止」时子工作流里正在跑的命令也要断开 */
  signal?: AbortSignal
}

export interface WorkflowInvokeResult {
  /** 子工作流是否跑成功（失败 / 递归 / 找不到都用 false，供下游 `{{last.ok}}` 判路） */
  ok: boolean
  /** 给模型 / 节点面板看的说明文本 */
  text: string
  /** 结束节点 finalValue（干净结果值）；工作流工具节点把它作为 resultValue 交给下游 */
  resultValue?: unknown
  run?: WorkflowRun
  workflow?: WorkflowDefinition
}

function readArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }
  return {}
}

/**
 * 按名字或 id 运行一条已保存的工作流，并把开始节点的入参传给它。
 *
 * `input` 与定时任务 / 项目预设任务是同一套语义：与开始节点「运行参数」合并，
 * 同名键以调用方传入的为准。
 */
export async function invokeWorkflowByQuery(
  rawArgs: unknown,
  options: WorkflowInvokeOptions = {},
): Promise<WorkflowInvokeResult> {
  const args = readArgs(rawArgs)
  const query = String(args.workflow ?? args.workflowId ?? args.name ?? args.id ?? '').trim()
  if (!query) {
    // 画布上的工具节点忘选目标工作流时，这句话会直接显示在节点面板里，
    // 所以带上可选名单 —— 只说「缺参数」，用户还得自己再翻一遍侧边栏。
    const names = listAgentWorkflowCatalog().map((item) => `- ${item.name}（id ${item.id}）`)
    return {
      ok: false,
      text: [
        'Error: 还没有选择要调用的工作流（arguments.workflow 为空）。',
        names.length ? '当前可用的工作流：' : '当前还没有任何保存的工作流。',
        ...names,
      ].join('\n'),
    }
  }

  const inputArg = args.input ?? args.arguments ?? args.params
  if (inputArg !== undefined && (typeof inputArg !== 'object' || Array.isArray(inputArg) || inputArg === null)) {
    return { ok: false, text: 'Error: input 必须是一个 JSON 对象，例如 {"ip": "10.0.0.1"}。' }
  }
  const externalInput = (inputArg ?? {}) as Record<string, unknown>

  const { workflow, candidates } = findWorkflowForAgent(query)
  if (!workflow) {
    if (candidates?.length) {
      return {
        ok: false,
        text: [
          `找到 ${candidates.length} 条名字相近的工作流，请确认要运行哪一条后用它精确的名字或 id 再调用一次：`,
          ...candidates.map((item) => `- ${item.name}（id ${item.id}）`),
        ].join('\n'),
      }
    }
    const names = listAgentWorkflowCatalog().map((item) => `- ${item.name}（id ${item.id}）`)
    return {
      ok: false,
      text: [
        `没有找到匹配「${query}」的工作流。`,
        names.length ? '当前可用的工作流：' : '当前还没有任何保存的工作流。',
        ...names,
      ].join('\n'),
    }
  }

  /**
   * 环保护：目标已在调用链里就直接返回，不再跑一次。
   *
   * 判断放在「发起调用时」，是因为这条工作流**还没开始跑**；压栈由执行器入口统一做
   * （`runWithWorkflowScope`），所以这里只读栈、不改栈。
   */
  if (isWorkflowInCallStack(workflow.id)) {
    return {
      ok: false,
      text: `Error: 工作流「${workflow.name}」在本次调用链里已经运行过，跳过以避免无限递归。`,
      workflow,
    }
  }

  try {
    const { workflowService } = await import('../../workflow/service')
    const run = await workflowService.runWorkflow(workflow, externalInput, options.signal)
    /**
     * 下游拿到的是子工作流结束节点的 `finalValue`（干净结果值），不是 `final`
     * （给人看的，`run_command` 上游时带 command / exit code 回显）。
     */
    const endValue = getWorkflowRunResultValue(run)
    return {
      ok: run.status === 'completed',
      text: formatWorkflowRunForAgent(run, workflow),
      resultValue: endValue.found ? endValue.value : undefined,
      run,
      workflow,
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return {
      ok: false,
      text: `Error: 运行工作流「${workflow.name}」失败：${formatWorkflowError(message)}`,
      workflow,
    }
  }
}

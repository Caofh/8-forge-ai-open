import { getWorkflowCallerParamNames } from '../../shared/workflow/run-input'
import type { WorkflowDefinition } from '../../shared/workflow/types'
import type { AgentWorkflowCatalogItem } from '../../shared/agents/tools'
import { listWorkflowDefinitions } from './storage'

/**
 * Ai-agent 的 `run_workflow` 工具能看到的工作流目录。
 *
 * ── 为什么需要这份目录（2026-10-27）─────────────────────────────────────────
 * 以前「让 Agent 用某个工作流」只有一条路：用户在输入框里用 `/工作流` 引入一条
 * （slash chip），把那一次的完整摘要塞进消息里，模型再照着摘要自己重放步骤。
 * 用户真正的诉求是**像说话一样直接调用**：「打开工作流：使用ssh打开云服务器ip」。
 * 模型要能自己挑到那一条，就必须在系统提示词里看到工作流名单 —— 但**只需名单**
 * （名字 / id / 描述 / 入参名），不需要节点与连线：那些在执行后由节点输出回答，
 * 提前塞进 prompt 只是白占上下文。
 *
 * 目录本体每次请求现读盘（一次 `listWorkflowDefinitions`，量级是十几条），
 * 因此刚新建的工作流不用重启就能被调用到。
 */

/** 目录条目：按最近更新时间倒序（与工作流侧边栏一致） */
export function listAgentWorkflowCatalog(): AgentWorkflowCatalogItem[] {
  return listWorkflowDefinitions().map((workflow) => ({
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    version: workflow.version,
    inputKeys: getWorkflowCallerParamNames(workflow),
  }))
}

export interface WorkflowLookupResult {
  workflow?: WorkflowDefinition
  /** 命中多条时的候选（用于回给模型让它挑一条） */
  candidates?: AgentWorkflowCatalogItem[]
}

function normalize(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[。.！!？?、,，；;\s]+$/g, '')
    .trim()
}

/**
 * 模型可能把用户原话整段传进来（「打开工作流：使用ssh打开云服务器ip。」）。
 * 这里额外产出「去掉冒号前缀」「去掉打开/执行工作流前缀」的候选，
 * 但**保留原文**一起尝试 —— 工作流名字里自己带冒号时（「部署：生产环境」），
 * 剥掉前缀反而会失配。
 */
function queryCandidates(query: string): string[] {
  const raw = normalize(query)
  const stripped = raw.replace(/^[^:：]*[:：]/, '').trim()
  const withoutVerb = raw
    .replace(/^(打开|执行|运行|启动|调用)\s*工作流\s*[:：]?/, '')
    .replace(/^工作流\s*[:：]?/, '')
    .trim()
  return [...new Set([raw, stripped, withoutVerb].filter(Boolean))]
}

/**
 * 按 id 或名字找一条工作流。
 *
 * 匹配顺序：id 全等 → 名字全等 → 名字包含。模型给的可能正好是名字，也可能只是
 * 「ssh」这样的片段；片段命中多条时**不做猜测**，把候选丢回去让模型确认，
 * 否则会跑错工作流（跑错一次的真实代价是执行了错误的命令）。
 */
export function findWorkflowForAgent(query: string): WorkflowLookupResult {
  const candidatesQuery = queryCandidates(query)
  if (!candidatesQuery.length) return {}

  const workflows = listWorkflowDefinitions()
  if (!workflows.length) return {}

  const byId = workflows.find((item) => candidatesQuery.some((wanted) => normalize(item.id) === wanted))
  const byName = workflows.find((item) => candidatesQuery.some((wanted) => normalize(item.name) === wanted))
  const exact = byId ?? byName
  if (exact) return { workflow: exact }

  const partial = workflows.filter((item) => {
    const name = normalize(item.name)
    if (!name) return false
    return candidatesQuery.some((wanted) => {
      if (name.includes(wanted)) return true
      // 单个字的名字（「A」「测」）几乎在任何句子里都出现，只允许全等匹配。
      return name.length >= 2 && wanted.includes(name)
    })
  })
  if (partial.length === 1) return { workflow: partial[0] }
  if (partial.length > 1) {
    return {
      candidates: partial.map((workflow) => ({
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        version: workflow.version,
      })),
    }
  }

  return {}
}

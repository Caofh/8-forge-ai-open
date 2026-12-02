import path from 'node:path'
import { listProjects } from '../project-storage'
import { getProjectGitRemote } from '../sql-DB/project-git-db'

/**
 * 当前项目「基本信息」—— Ai-agent 的内置工具 `read_project_info`。
 *
 * ── 返回什么 ───────────────────────────────────────────────────────────────
 * 严格对齐侧栏「编辑项目」弹窗里的字段，只去掉其中一项：
 * - 项目名称（workspace.json 的 `name`）
 * - git地址（projects.sqlite 的 `project_git_remotes.remote_url`，与 .git 解耦的独立字段）
 * - 详细描述（workspace.json 的 `description`，Markdown 原文；弹窗下方那块
 *   「Markdown 预览」就是它的渲染结果，不单独返回）
 * 弹窗里的「项目路径」按需求**不返回**：系统的 project context 里已经带了会话的
 * shell cwd，再回一遍路径没有意义，而且需求明确要求排除。
 *
 * ── 为什么单独成工具 ───────────────────────────────────────────────────────
 * 系统提示词里的 project context 只放运行环境（应用版本、目录等）与
 * customPrompt / memory，不放项目名称 / 描述 / git地址；这些是用户维护的
 * 「项目自我介绍」，用户在会话里问「当前项目基本信息」时才需要。
 * 让模型按需取一次，比每轮都塞进 prompt 的稳定前缀更省上下文
 * （与 `read_data_record` 只给目录、正文按需取是同一取舍）。
 */

/**
 * 拼一段可直接贴在回答最前面的 Markdown。
 *
 * 需求是「在最终数据结果前面插入这几块数据」，给模型一份已经排好版的文本，
 * 比让它自己决定字段顺序、加粗方式和空值处理更稳，也保证格式每次一致。
 */
function buildMarkdownBlock(fields: {
  name: string
  gitAddress: string
  description: string
}): string {
  const description = fields.description.trim()
  return [
    `**项目名称**：${fields.name || '（未填写）'}`,
    `**git地址**：${fields.gitAddress || '（未记录）'}`,
    '',
    '**详细描述**：',
    '',
    description || '（未填写）',
  ].join('\n')
}

function projectMissingPayload() {
  return JSON.stringify({
    ok: false,
    error: '当前会话没有绑定项目',
    hint: '不要猜测项目名称、git地址或描述。请告知用户：只有绑定项目的会话才能读取项目基本信息。',
  })
}

/**
 * 读取当前会话所属项目的基本信息。
 *
 * `workspaceRoot` 是会话绑定的工作目录：按它反查项目，与 `update_project_memory` /
 * `create_document` 的来源归属完全同一套定位方式。问AI 小窗（忽略项目）、工作流这类
 * 没有项目归属的入口会落到「无项目」分支，避免模型凭空编一个项目名出来。
 */
export function readProjectInfoForAgent(workspaceRoot?: string): string {
  const root = workspaceRoot?.trim()
  if (!root) return projectMissingPayload()

  const resolved = path.resolve(root)
  const project = listProjects().find(
    (item) => item.rootPath?.trim() && path.resolve(item.rootPath) === resolved,
  )
  if (!project) return projectMissingPayload()

  // git 地址是独立字段（不回源 .git）；历史项目没有记录时返回空串，不当成错误。
  let gitAddress = ''
  try {
    gitAddress = getProjectGitRemote(project.id)
  } catch (error) {
    console.warn('[project-info] 读取项目 git 地址失败:', project.id, error)
  }

  const name = project.name?.trim() ?? ''
  const description = project.description ?? ''

  return JSON.stringify({
    ok: true,
    projectId: project.id,
    name,
    gitAddress,
    description,
    /** 已排好版的文本：可直接放在回答最前面 */
    markdown: buildMarkdownBlock({ name, gitAddress, description }),
    message:
      '以上是当前项目「编辑项目」里的信息（项目名称 / git地址 / 详细描述，不含项目路径）。'
      + '回答时请先原样输出 markdown 这段，再继续后面的内容。',
  })
}

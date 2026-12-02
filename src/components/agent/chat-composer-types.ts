import type { SlashChipStorage } from '@shared/agents/types'

export interface GitCommitShortcutPayload {
  message: string
  shouldPush: boolean
  branch: string
  bypassHooks?: boolean
  makeAiCommitToastId?: number
  resolve?: () => void
  reject?: (error?: unknown) => void
}

export type GitCommitPrefix = 'feat' | 'fix' | 'refactor' | 'style' | 'docs' | 'test' | 'chore' | 'auto'

export type GitCommitLanguage = 'zh-CN' | 'en' | 'auto'

export interface GitCommitGenerationOptions {
  prefix: GitCommitPrefix
  language: GitCommitLanguage
}

/** Slash 命令里「文件」选择用的目录条目 */
export interface SlashDirItem {
  name: string
  isDirectory: boolean
  absolutePath: string
}

/** Slash 命令里「Skill」选择用，只带目录元信息 */
export interface SlashSkillItem {
  id: string
  name: string
  description: string
  scope?: 'global' | 'project'
}

/** Slash 命令里「MCP」选择用 */
export interface SlashMcpItem {
  id: string
  name: string
  type?: string
  commandLabel?: string
  toolCount?: number
}

/** Slash 命令里「工作流」选择用，只带列表需要的元信息 */
export interface SlashWorkflowItem {
  id: string
  name: string
  description: string
  version?: number
  updatedAt?: string
}

/**
 * Slash 命令里「会话」选择用：任一项目下的一条 agent 会话。
 *
 * 带上项目信息是必需的：会话记录本身只知道自己属于哪个 projectId，
 * 而「作为线索」交给模型时，项目名与项目路径往往决定了这段讨论的上下文
 * （同一个「修复 bug」的会话，发生在哪个仓库里完全是两件事）。
 */
export interface SlashSessionItem {
  id: string
  title: string
  projectId: string
  projectName: string
  projectRootPath?: string
  messageCount: number
  updatedAt?: string
}

/** Slash 命令「会话」选择的第一级：项目列表（只保留选择需要的字段） */
export interface SlashSessionProjectItem {
  id: string
  name: string
  rootPath: string
}

/** Slash 命令里「文档」选择用：文档模块（文档-写作）里的文档，附所属空间名便于区分 */
export interface SlashDocumentItem {
  id: string
  title: string
  spaceId: string
  spaceName: string
  charCount?: number
  updatedAt?: string
}

/** 通过 slash 命令选中的 Skill / MCP / 会话 / 工作流 / 文档，在输入框上方以「标签」形式展示，发送时合并成指令文本 */
export interface SlashCommandChip {
  kind: 'skill' | 'mcp' | 'file' | 'workflow' | 'document' | 'session'
  id: string
  label: string
  /** 内部标识，用于区分同类多个标签 */
  key: string
  /** 是否为项目级（skill 专用） */
  scope?: 'global' | 'project'
  /** 引入内容的快照（会话记录 / 文档正文 / 工作流摘要）；发送时随消息一起交给模型 */
  content?: string
  /** 引入内容的物理存储位置（文档标签：SQLite 库目录与文件名，供模型 run_command 回查） */
  storage?: SlashChipStorage
  /** 会话标签所属项目（项目名 / 项目路径随会话一起交给模型，历史标签也能看出会话属于哪个项目） */
  projectName?: string
  projectRootPath?: string
}

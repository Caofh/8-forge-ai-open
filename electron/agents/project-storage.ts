import fs from 'node:fs'
import path from 'node:path'
import { getAgentsDir } from '../app/paths'
import { invalidateCachedFile, readJsonFileCached } from './fs-cache'
import { AgentErrors } from '../../shared/agents/errors'
import type {
  AgentWorkspace,
  CoreAgentMode,
  ParallelRequirementGroup,
  ParallelRequirementsData,
  ProjectCommonPrompt,
  ProjectGroup,
  ProjectPresetTerminalCommand,
  ProjectPresetTask,
  ProjectPresetTaskDraft,
  WorkspaceProject,
} from '../../shared/agents/types'
import { createProjectGroup, createProjectPresetTask, createWorkspaceProject } from '../../shared/agents/types'

const WORKSPACE_FILE = 'workspace.json'
const PARALLEL_REQUIREMENTS_FILE = 'parallel-requirements.json'

function workspacePath() {
  return path.join(getAgentsDir(), WORKSPACE_FILE)
}

function projectDataDir(projectId: string) {
  return path.join(getAgentsDir(), 'projects', projectId)
}

function parallelRequirementsPath(projectId: string) {
  return path.join(projectDataDir(projectId), PARALLEL_REQUIREMENTS_FILE)
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}

/**
 * 工作区文件读取（带 stat 指纹缓存）。
 *
 * `listProjects()` 在每一次模型请求的 system prompt 组装里都会走一遍
 * （getAgentProjectContext / skill-loader 都要按 rootPath 找项目），
 * 原先等于每轮同步读盘 + JSON.parse 一次 workspace.json。
 */
function readWorkspaceJson(file: string): Partial<AgentWorkspace> {
  return readJsonFileCached<Partial<AgentWorkspace>>(file, {})
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
  invalidateCachedFile(file)
}

function now() {
  return new Date().toISOString()
}

function normalizeWorkspace(raw: Partial<AgentWorkspace>): AgentWorkspace {
  const groups = (raw.groups ?? [])
    .filter((group) => group && typeof group === 'object')
    .map((group) => ({
      ...createProjectGroup(),
      ...group,
      id: group.id || crypto.randomUUID(),
      name: group.name?.trim() || '',
      createdAt: group.createdAt || now(),
      updatedAt: group.updatedAt || group.createdAt || now(),
    }))

  const validGroupIds = new Set(groups.map((group) => group.id))

  const projects = (raw.projects ?? []).map((project) => ({
    ...createWorkspaceProject(),
    ...project,
    id: project.id || crypto.randomUUID(),
    // 分组被删除后，项目上的 groupId 需要一并清理，避免出现指向不存在分组的数据。
    groupId: typeof project.groupId === 'string' && validGroupIds.has(project.groupId)
      ? project.groupId
      : undefined,
    rootPath: project.rootPath?.trim() || '',
    isWorktree: project.isWorktree === true,
    worktreeSourceProjectId: typeof project.worktreeSourceProjectId === 'string' ? project.worktreeSourceProjectId : undefined,
    worktreeSourceRootPath: typeof project.worktreeSourceRootPath === 'string' ? project.worktreeSourceRootPath : undefined,
    enabledSkillIds: project.enabledSkillIds ?? [],
    customPrompt: typeof project.customPrompt === 'string' ? project.customPrompt : '',
    memory: typeof project.memory === 'string' ? project.memory : '',
    coreAgent: typeof project.coreAgent === 'string' &&
      (project.coreAgent === 'codex-cli' || project.coreAgent === 'claude-cli' || project.coreAgent === '8-forge-ai')
      ? project.coreAgent
      : undefined,
    commonPrompts: (project.commonPrompts ?? [])
      .filter((prompt) => prompt && typeof prompt === 'object')
      .map((prompt) => ({
        id: prompt.id || crypto.randomUUID(),
        name: prompt.name?.trim() || 'Untitled prompt',
        content: typeof prompt.content === 'string' ? prompt.content : '',
        createdAt: prompt.createdAt || now(),
        updatedAt: prompt.updatedAt || prompt.createdAt || now(),
      })),
    presetTasks: (project.presetTasks ?? []).map((task) => ({
      ...createProjectPresetTask(),
      ...task,
      id: task.id || crypto.randomUUID(),
      name: task.name?.trim() || 'Untitled task',
      content: task.content ?? '',
      autoClose: task.autoClose === true,
      terminalCommands: normalizeTerminalCommands(task.terminalCommands),
    })),
  }))

  const activeProjectId = projects.some((p) => p.id === raw.activeProjectId)
    ? raw.activeProjectId!
    : projects[0]?.id ?? null

  return { projects, activeProjectId, groups }
}

export function loadWorkspace(): AgentWorkspace {
  const raw = readWorkspaceJson(workspacePath())
  const workspace = normalizeWorkspace(raw)
  if (!fs.existsSync(workspacePath())) {
    saveWorkspace(workspace)
  }
  return workspace
}

export function saveWorkspace(workspace: AgentWorkspace) {
  writeJson(workspacePath(), normalizeWorkspace(workspace))
}

export function listProjects(): WorkspaceProject[] {
  return loadWorkspace().projects
}

export function reorderProjects(projectIds: string[]): WorkspaceProject[] {
  const workspace = loadWorkspace()
  const requestedIds = projectIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  const currentIds = workspace.projects.map((project) => project.id)
  const requestedSet = new Set(requestedIds)
  const currentSet = new Set(currentIds)
  if (
    requestedIds.length !== currentIds.length
    || requestedSet.size !== requestedIds.length
    || requestedIds.some((id) => !currentSet.has(id))
  ) {
    throw new Error('项目排序数据无效')
  }

  const projectsById = new Map(workspace.projects.map((project) => [project.id, project]))
  workspace.projects = requestedIds.map((id) => projectsById.get(id)!).filter(Boolean)
  saveWorkspace(workspace)
  return workspace.projects
}

/**
 * 调整自定义分组在侧栏中的显示顺序。
 * 只接收当前存在分组的完整 id 列表，「未分组」区段固定在自定义分组之前，不参与排序。
 */
export function reorderProjectGroups(groupIds: string[]): ProjectGroup[] {
  const workspace = loadWorkspace()
  const groups = workspace.groups ?? []
  const requestedIds = groupIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  const currentIds = groups.map((group) => group.id)
  const currentSet = new Set(currentIds)
  if (
    requestedIds.length !== currentIds.length
    || new Set(requestedIds).size !== requestedIds.length
    || requestedIds.some((id) => !currentSet.has(id))
  ) {
    throw new Error('分组排序数据无效')
  }

  const groupsById = new Map(groups.map((group) => [group.id, group]))
  // 仅调整排列顺序；分组内容未变，因此不更新 updatedAt。
  workspace.groups = requestedIds.map((id) => groupsById.get(id)!).filter(Boolean)
  saveWorkspace(workspace)
  return workspace.groups
}

export function listProjectGroups(): ProjectGroup[] {
  return loadWorkspace().groups ?? []
}

export function createProjectGroupItem(name: string): ProjectGroup {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(AgentErrors.PROJECT_GROUP_NAME_EMPTY)

  const workspace = loadWorkspace()
  const group = createProjectGroup({ name: trimmedName })
  workspace.groups = [...(workspace.groups ?? []), group]
  saveWorkspace(workspace)
  return group
}

export function renameProjectGroup(id: string, name: string): ProjectGroup {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(AgentErrors.PROJECT_GROUP_NAME_EMPTY)

  const workspace = loadWorkspace()
  const group = (workspace.groups ?? []).find((item) => item.id === id)
  if (!group) throw new Error(AgentErrors.PROJECT_GROUP_NOT_FOUND)

  group.name = trimmedName
  group.updatedAt = now()
  saveWorkspace(workspace)
  return group
}

/**
 * 删除分组：仅当分组内没有项目时才允许删除。
 * 分组内仍有项目时抛出 PROJECT_GROUP_NOT_EMPTY，由调用方提示用户先移出或删除项目。
 */
export function removeProjectGroup(id: string): WorkspaceProject[] {
  const workspace = loadWorkspace()
  const groups = workspace.groups ?? []
  if (!groups.some((group) => group.id === id)) {
    throw new Error(AgentErrors.PROJECT_GROUP_NOT_FOUND)
  }

  const occupied = workspace.projects.some((project) => project.groupId === id)
  if (occupied) throw new Error(AgentErrors.PROJECT_GROUP_NOT_EMPTY)

  workspace.groups = groups.filter((group) => group.id !== id)
  saveWorkspace(workspace)
  return workspace.projects
}

/** 设置项目所属分组；groupId 为空表示移出分组。 */
export function setProjectGroup(projectId: string, groupId: string | null): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  const normalizedGroupId = typeof groupId === 'string' ? groupId.trim() : ''
  if (normalizedGroupId) {
    const exists = (workspace.groups ?? []).some((group) => group.id === normalizedGroupId)
    if (!exists) throw new Error(AgentErrors.PROJECT_GROUP_NOT_FOUND)
    project.groupId = normalizedGroupId
  } else {
    delete project.groupId
  }
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

/**
 * 分组内项目排序。
 * 只接受归属于同一分组的项目 id，避免跨分组排序打乱其他分组的数据。
 */
export function reorderProjectGroupProjects(groupId: string | null, projectIds: string[]): WorkspaceProject[] {
  const workspace = loadWorkspace()
  const normalizedGroupId = typeof groupId === 'string' ? groupId.trim() : ''
  if (normalizedGroupId && !(workspace.groups ?? []).some((group) => group.id === normalizedGroupId)) {
    throw new Error(AgentErrors.PROJECT_GROUP_NOT_FOUND)
  }

  const inGroup = workspace.projects.filter((project) => (
    normalizedGroupId ? project.groupId === normalizedGroupId : !project.groupId
  ))
  const requestedIds = projectIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  const inGroupIds = new Set(inGroup.map((project) => project.id))
  if (
    requestedIds.length !== inGroup.length
    || new Set(requestedIds).size !== requestedIds.length
    || requestedIds.some((id) => !inGroupIds.has(id))
  ) {
    throw new Error('项目排序数据无效')
  }

  const projectsById = new Map(inGroup.map((project) => [project.id, project]))
  let cursor = 0
  workspace.projects = workspace.projects.map((project) => (
    inGroupIds.has(project.id) ? projectsById.get(requestedIds[cursor++])! : project
  ))
  saveWorkspace(workspace)
  return workspace.projects
}

export function getActiveProject(): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === workspace.activeProjectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  return project
}

export function getProject(id: string): WorkspaceProject | null {
  return loadWorkspace().projects.find((p) => p.id === id) ?? null
}

export function setActiveProject(id: string): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === id)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  workspace.activeProjectId = id
  saveWorkspace(workspace)
  return project
}

function resolveProjectRoot(rootPath: string): string {
  const trimmed = rootPath.trim()
  if (!trimmed) throw new Error(AgentErrors.PROJECT_ROOT_REQUIRED)
  const resolved = path.resolve(trimmed)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
  }
  return resolved
}

export function createProject(name: string, rootPath: string): WorkspaceProject {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)

  const resolvedRoot = resolveProjectRoot(rootPath)
  const workspace = loadWorkspace()
  const project = createWorkspaceProject({
    name: trimmedName,
    rootPath: resolvedRoot,
  })
  workspace.projects.unshift(project)
  workspace.activeProjectId = project.id
  saveWorkspace(workspace)
  return project
}

export function addWorktreeProject(
  name: string,
  rootPath: string,
  sourceProject: WorkspaceProject,
): WorkspaceProject {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)

  const resolvedRoot = resolveProjectRoot(rootPath)
  const workspace = loadWorkspace()
  const project = createWorkspaceProject({
    name: trimmedName,
    rootPath: resolvedRoot,
    isWorktree: true,
    worktreeSourceProjectId: sourceProject.id,
    worktreeSourceRootPath: sourceProject.rootPath,
    customPrompt: sourceProject.customPrompt ?? '',
    memory: sourceProject.memory ?? '',
    coreAgent: sourceProject.coreAgent,
    commonPrompts: (sourceProject.commonPrompts ?? []).map((prompt) => ({ ...prompt })),
  })
  workspace.projects.unshift(project)
  workspace.activeProjectId = project.id
  saveWorkspace(workspace)
  return project
}

export function renameProject(id: string, name: string, description?: string, rootPath?: string): WorkspaceProject {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)

  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === id)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  project.name = trimmedName
  if (description !== undefined) {
    project.description = description.trim() || undefined
  }
  if (rootPath !== undefined) {
    project.rootPath = resolveProjectRoot(rootPath)
  }
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

export function removeProject(id: string): WorkspaceProject | null {
  const workspace = loadWorkspace()
  const index = workspace.projects.findIndex((p) => p.id === id)
  if (index === -1) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  workspace.projects.splice(index, 1)
  if (workspace.activeProjectId === id) {
    workspace.activeProjectId = workspace.projects[0]?.id ?? null
  }
  saveWorkspace(workspace)
  return workspace.projects.find((p) => p.id === workspace.activeProjectId) ?? null
}

export function setProjectEnabledSkills(projectId: string, skillIds: string[]): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  project.enabledSkillIds = skillIds
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

export function setProjectCoreAgent(
  projectId: string,
  coreAgent: CoreAgentMode | '' | null,
): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  if (coreAgent === '' || coreAgent == null) {
    delete project.coreAgent
  } else {
    project.coreAgent = coreAgent
  }
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

export function setProjectCustomPrompt(projectId: string, customPrompt: string): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  project.customPrompt = customPrompt
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

export function setProjectMemory(projectId: string, memory: string): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  project.memory = memory.replace(/\r\n/g, '\n').trim()
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project
}

export function setProjectCommonPrompts(
  projectId: string,
  commonPrompts: ProjectCommonPrompt[],
): WorkspaceProject {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  const timestamp = now()
  project.commonPrompts = commonPrompts.map((prompt) => ({
    id: prompt.id || crypto.randomUUID(),
    name: prompt.name.trim(),
    content: prompt.content,
    createdAt: prompt.createdAt || timestamp,
    updatedAt: prompt.updatedAt || timestamp,
  })).filter((prompt) => prompt.name && prompt.content.trim())
  project.updatedAt = timestamp
  saveWorkspace(workspace)
  return project
}

function updateProjectPresetTasks(
  projectId: string,
  updater: (tasks: ProjectPresetTask[]) => ProjectPresetTask[],
): ProjectPresetTask[] {
  const workspace = loadWorkspace()
  const project = workspace.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

  project.presetTasks = updater(project.presetTasks ?? [])
  project.updatedAt = now()
  saveWorkspace(workspace)
  return project.presetTasks
}

function normalizePresetTaskDraft(draft: ProjectPresetTaskDraft): ProjectPresetTaskDraft {
  const name = draft.name.trim()
  if (!name) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)
  const terminalCommands = normalizeTerminalCommands(draft.terminalCommands)
  return {
    name,
    type: draft.type,
    content: draft.content ?? '',
    description: draft.description?.trim() || '',
    workflowId: draft.workflowId?.trim() || '',
    workflowInput: draft.workflowInput ?? '',
    autoClose: draft.autoClose === true,
    terminalCommands,
  }
}

function normalizeTerminalCommands(commands?: ProjectPresetTerminalCommand[]): ProjectPresetTerminalCommand[] {
  return (commands ?? [])
    .map((command, index) => ({
      id: command.id || crypto.randomUUID(),
      name: command.name?.trim() || `终端 ${index + 1}`,
      command: command.command?.trim() || '',
      autoClose: command.autoClose === true,
    }))
    .filter((command) => command.command)
}

export function listProjectPresetTasks(projectId: string): ProjectPresetTask[] {
  const project = getProject(projectId)
  if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  return project.presetTasks ?? []
}

export function createProjectPresetTaskItem(
  projectId: string,
  draft: ProjectPresetTaskDraft,
): ProjectPresetTask {
  const normalized = normalizePresetTaskDraft(draft)
  const task = createProjectPresetTask(normalized)
  updateProjectPresetTasks(projectId, (tasks) => [task, ...tasks])
  return task
}

export function updateProjectPresetTaskItem(
  projectId: string,
  taskId: string,
  draft: ProjectPresetTaskDraft,
): ProjectPresetTask {
  const normalized = normalizePresetTaskDraft(draft)
  let updated: ProjectPresetTask | null = null
  updateProjectPresetTasks(projectId, (tasks) => tasks.map((task) => {
    if (task.id !== taskId) return task
    updated = { ...task, ...normalized, updatedAt: now() }
    return updated
  }))
  if (!updated) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  return updated
}

export function deleteProjectPresetTaskItem(projectId: string, taskId: string) {
  updateProjectPresetTasks(projectId, (tasks) => tasks.filter((task) => task.id !== taskId))
}

function normalizeParallelRequirementsData(raw: Partial<ParallelRequirementsData>): ParallelRequirementsData {
  const timestamp = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now()
  const groups = (raw.groups ?? []).map<ParallelRequirementGroup>((group) => {
    const groupCreatedAt = typeof group.createdAt === 'string' && group.createdAt ? group.createdAt : timestamp
    const groupUpdatedAt = typeof group.updatedAt === 'string' && group.updatedAt ? group.updatedAt : groupCreatedAt
    return {
      id: group.id || crypto.randomUUID(),
      title: group.title?.trim() || '未命名需求组',
      baselineBranch: typeof group.baselineBranch === 'string' ? group.baselineBranch : '',
      createdAt: groupCreatedAt,
      updatedAt: groupUpdatedAt,
      items: (group.items ?? []).map((item) => {
        const itemCreatedAt = typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : groupCreatedAt
        return {
          id: item.id || crypto.randomUUID(),
          title: item.title?.trim() || '未命名需求',
          status: item.status === 'completed' ? 'completed' : 'pending',
          completedAt: typeof item.completedAt === 'string' && item.completedAt ? item.completedAt : undefined,
          targetBranch: typeof item.targetBranch === 'string' ? item.targetBranch : '',
          content: typeof item.content === 'string' ? item.content : '',
          attachments: (item.attachments ?? [])
            .filter((attachment) => attachment?.id && attachment?.kind && attachment?.name)
            .map((attachment) => ({
              id: attachment.id,
              kind: attachment.kind,
              name: attachment.name,
              mimeType: attachment.mimeType ?? '',
              data: attachment.data ?? '',
              textContent: attachment.textContent,
              filePath: typeof attachment.filePath === 'string' ? attachment.filePath : undefined,
              rootPath: typeof attachment.rootPath === 'string' ? attachment.rootPath : undefined,
              size: typeof attachment.size === 'number' ? attachment.size : 0,
            })),
          parallelChildSession: item.parallelChildSession
            ? {
                ...item.parallelChildSession,
                messages: item.parallelChildSession.messages ?? [],
              }
            : undefined,
          createdAt: itemCreatedAt,
          updatedAt: typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : itemCreatedAt,
        }
      }),
    }
  })
  return { groups, updatedAt: timestamp }
}

export function getParallelRequirements(projectId: string): ParallelRequirementsData {
  if (!getProject(projectId)) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  const file = parallelRequirementsPath(projectId)
  const data = normalizeParallelRequirementsData(readJson<Partial<ParallelRequirementsData>>(file, { groups: [] }))
  if (!fs.existsSync(file)) {
    saveParallelRequirements(projectId, data)
  }
  return data
}

export function saveParallelRequirements(projectId: string, data: ParallelRequirementsData): ParallelRequirementsData {
  if (!getProject(projectId)) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  const normalized = normalizeParallelRequirementsData({ ...data, updatedAt: now() })
  writeJson(parallelRequirementsPath(projectId), normalized)
  return normalized
}

export function ensureDefaultProjectForSessions(): string {
  const workspace = loadWorkspace()
  if (!workspace.activeProjectId) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  return workspace.activeProjectId
}

export function migrateSessionProjectId(projectId?: string): string {
  if (projectId) return projectId
  return ensureDefaultProjectForSessions()
}

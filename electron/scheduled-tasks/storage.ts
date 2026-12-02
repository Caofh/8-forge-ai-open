import fs from 'node:fs'
import path from 'node:path'
import { getScheduledTasksDir } from '../app/paths'
import type {
  ScheduledTask,
  ScheduledTaskActionType,
  ScheduledTaskAgentPromptSessionMode,
  ScheduledTaskDraft,
  ScheduledTaskRunLog,
} from '../../shared/scheduled-tasks/types'
import { formatScheduledTaskSessionName, stripScheduledTaskSessionNamePrefix } from '../../shared/scheduled-tasks/constants'

const TASKS_FILE = 'tasks.json'
const RUN_LOGS_FILE = 'run-logs.json'
const MAX_RUN_LOGS = 500

function now() {
  return new Date().toISOString()
}

function tasksFile() {
  return path.join(getScheduledTasksDir(), TASKS_FILE)
}

function runLogsFile() {
  return path.join(getScheduledTasksDir(), RUN_LOGS_FILE)
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
}

function safeActionType(value: unknown): ScheduledTaskActionType {
  return value === 'openUrl' || value === 'agentPrompt' || value === 'shell' || value === 'push' || value === 'workflow'
    ? value
    : 'shell'
}

function safeAgentPromptSessionMode(value: unknown): ScheduledTaskAgentPromptSessionMode {
  return value === 'existing' ? 'existing' : 'new'
}

function normalizeTask(value: Partial<ScheduledTask>): ScheduledTask | null {
  const id = typeof value.id === 'string' && value.id.trim()
    ? value.id.trim()
    : ''
  if (!id) return null
  const timestamp = typeof value.updatedAt === 'string' && value.updatedAt
    ? value.updatedAt
    : now()
  return {
    id,
    name: formatScheduledTaskSessionName(typeof value.name === 'string' && value.name.trim()
      ? value.name.trim()
      : '未命名定时任务'),
    schedule: typeof value.schedule === 'string' && value.schedule.trim()
      ? value.schedule.trim()
      : '--',
    description: typeof value.description === 'string' ? value.description : '',
    enabled: value.enabled !== false,
    notifyOnRun: value.notifyOnRun !== false,
    actionType: safeActionType(value.actionType),
    actionPayload: typeof value.actionPayload === 'string'
      ? value.actionPayload
      : (typeof value.description === 'string' ? value.description : ''),
    targetProjectId: typeof value.targetProjectId === 'string' ? value.targetProjectId : '',
    agentPromptSessionMode: safeAgentPromptSessionMode(value.agentPromptSessionMode),
    agentPromptSessionId: typeof value.agentPromptSessionId === 'string' ? value.agentPromptSessionId : '',
    workflowId: typeof value.workflowId === 'string' ? value.workflowId : '',
    workflowInput: typeof value.workflowInput === 'string' ? value.workflowInput : '',
    workingDirectory: typeof value.workingDirectory === 'string' ? value.workingDirectory : '',
    createdAt: typeof value.createdAt === 'string' && value.createdAt ? value.createdAt : timestamp,
    updatedAt: timestamp,
    lastRunAt: typeof value.lastRunAt === 'string' ? value.lastRunAt : undefined,
    nextRunAt: typeof value.nextRunAt === 'string' ? value.nextRunAt : undefined,
    lastRunStatus: value.lastRunStatus,
    lastRunMessage: typeof value.lastRunMessage === 'string' ? value.lastRunMessage : undefined,
  }
}

function normalizeDraft(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  return {
    name: formatScheduledTaskSessionName(stripScheduledTaskSessionNamePrefix(draft.name.trim())),
    schedule: draft.schedule.trim(),
    description: draft.description.trim(),
    enabled: draft.enabled !== false,
    notifyOnRun: draft.notifyOnRun !== false,
    actionType: safeActionType(draft.actionType),
    actionPayload: draft.actionPayload.trim(),
    targetProjectId: draft.targetProjectId?.trim() || '',
    agentPromptSessionMode: safeAgentPromptSessionMode(draft.agentPromptSessionMode),
    agentPromptSessionId: draft.agentPromptSessionId?.trim() || '',
    workflowId: draft.workflowId?.trim() || '',
    workflowInput: draft.workflowInput ?? '',
    workingDirectory: draft.workingDirectory?.trim() || '',
  }
}

export function listScheduledTasks(): ScheduledTask[] {
  const raw = readJson<Partial<ScheduledTask>[]>(tasksFile(), [])
  if (!Array.isArray(raw)) return []
  return raw
    .map(normalizeTask)
    .filter((task): task is ScheduledTask => task !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function saveScheduledTasks(tasks: ScheduledTask[]) {
  writeJson(tasksFile(), tasks)
}

export function createScheduledTask(draft: ScheduledTaskDraft): ScheduledTask {
  const nextDraft = normalizeDraft(draft)
  if (!nextDraft.name) throw new Error('Scheduled task name is required')
  if (!nextDraft.schedule) throw new Error('Scheduled task schedule is required')
  if (nextDraft.actionType !== 'workflow' && !nextDraft.actionPayload) {
    throw new Error('Scheduled task action payload is required')
  }
  const timestamp = now()
  const task: ScheduledTask = {
    ...nextDraft,
    id: crypto.randomUUID(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  saveScheduledTasks([task, ...listScheduledTasks()])
  return task
}

export function updateScheduledTask(id: string, draft: ScheduledTaskDraft): ScheduledTask {
  const nextDraft = normalizeDraft(draft)
  if (!nextDraft.name) throw new Error('Scheduled task name is required')
  if (!nextDraft.schedule) throw new Error('Scheduled task schedule is required')
  if (nextDraft.actionType !== 'workflow' && !nextDraft.actionPayload) {
    throw new Error('Scheduled task action payload is required')
  }
  const tasks = listScheduledTasks()
  const index = tasks.findIndex((task) => task.id === id)
  if (index < 0) throw new Error('Scheduled task not found')
  const next: ScheduledTask = {
    ...tasks[index],
    ...nextDraft,
    updatedAt: now(),
  }
  tasks[index] = next
  saveScheduledTasks(tasks)
  return next
}

export function deleteScheduledTask(id: string) {
  const tasks = listScheduledTasks()
  if (!tasks.some((task) => task.id === id)) throw new Error('Scheduled task not found')
  saveScheduledTasks(tasks.filter((task) => task.id !== id))
}

export function patchScheduledTask(id: string, patch: Partial<ScheduledTask>): ScheduledTask | null {
  const tasks = listScheduledTasks()
  const index = tasks.findIndex((task) => task.id === id)
  if (index < 0) return null
  const next: ScheduledTask = {
    ...tasks[index],
    ...patch,
    id: tasks[index].id,
    updatedAt: patch.updatedAt ?? tasks[index].updatedAt,
  }
  tasks[index] = next
  saveScheduledTasks(tasks)
  return next
}

export function listScheduledTaskRunLogs(taskId?: string): ScheduledTaskRunLog[] {
  const logs = readJson<ScheduledTaskRunLog[]>(runLogsFile(), [])
  if (!Array.isArray(logs)) return []
  return logs
    .filter((log) => !taskId || log.taskId === taskId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

export function appendScheduledTaskRunLog(log: ScheduledTaskRunLog) {
  const logs = [log, ...listScheduledTaskRunLogs()].slice(0, MAX_RUN_LOGS)
  writeJson(runLogsFile(), logs)
}

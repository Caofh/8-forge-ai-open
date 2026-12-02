import { BrowserWindow, shell } from 'electron'
import { showSystemNotification } from '../app/system-notification'
import { workflowService } from '../workflow/service'
import { parseRunInputJson } from '../../shared/workflow/run-input'
import fs from 'node:fs'
import os from 'node:os'
import type {
  ScheduledTask,
  ScheduledTaskAgentPromptCompletedPayload,
  ScheduledTaskDraft,
  ScheduledTaskRunLog,
  ScheduledTasksChangedPayload,
} from '../../shared/scheduled-tasks/types'
import { getProject } from '../agents/project-storage'
import { agentService } from '../agents/service'
import { runCommand } from '../agents/tools/shell'
import {
  appendScheduledTaskRunLog,
  createScheduledTask,
  deleteScheduledTask,
  listScheduledTaskRunLogs,
  listScheduledTasks,
  patchScheduledTask,
  saveScheduledTasks,
  updateScheduledTask,
} from './storage'
import { formatScheduledTaskRunSessionName } from '../../shared/scheduled-tasks/constants'

const CHECK_INTERVAL_MS = 30_000
const MIN_DELAY_MS = 1_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const MAX_CATCH_UP_LATE_MS = 60 * 60_000

type Timer = ReturnType<typeof setTimeout>

const timers = new Map<string, Timer>()
const runningTaskIds = new Set<string>()
let tickTimer: Timer | null = null

function now() {
  return new Date().toISOString()
}

function todayAt(hour: number, minute: number, base: Date) {
  const next = new Date(base)
  next.setHours(hour, minute, 0, 0)
  return next
}

function parseTime(value: string) {
  const match = value.match(/(\d{1,2})[:：](\d{1,2})/)
  if (!match) return null
  const hour = Number.parseInt(match[1], 10)
  const minute = Number.parseInt(match[2], 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute }
}

function weekdayOf(date: Date) {
  const day = date.getDay()
  return day === 0 ? 7 : day
}

function parseWeekday(value: string) {
  const normalized = value.toLowerCase()
  const zhMap: Array<[RegExp, number]> = [
    [/周一|星期一/, 1],
    [/周二|星期二/, 2],
    [/周三|星期三/, 3],
    [/周四|星期四/, 4],
    [/周五|星期五/, 5],
    [/周六|星期六/, 6],
    [/周日|周天|星期日|星期天/, 7],
  ]
  for (const [pattern, day] of zhMap) {
    if (pattern.test(normalized)) return day
  }
  const enMap: Array<[RegExp, number]> = [
    [/\b(mon|monday)\b/, 1],
    [/\b(tue|tuesday)\b/, 2],
    [/\b(wed|wednesday)\b/, 3],
    [/\b(thu|thursday)\b/, 4],
    [/\b(fri|friday)\b/, 5],
    [/\b(sat|saturday)\b/, 6],
    [/\b(sun|sunday)\b/, 7],
  ]
  for (const [pattern, day] of enMap) {
    if (pattern.test(normalized)) return day
  }
  return null
}

function parseCronField(value: string, min: number, max: number, aliases?: Record<string, number>) {
  const allowed = new Set<number>()
  const normalized = value.toLowerCase()
  const parts = normalized.split(',')
  if (!parts.length) return null

  for (const rawPart of parts) {
    const part = rawPart.trim()
    if (!part) return null
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart === undefined ? 1 : Number.parseInt(stepPart, 10)
    if (!Number.isFinite(step) || step <= 0) return null

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [startPart, endPart] = rangePart.split('-')
      start = parseCronFieldValue(startPart, aliases)
      end = parseCronFieldValue(endPart, aliases)
    } else {
      start = parseCronFieldValue(rangePart, aliases)
      end = start
    }

    if (start < min || start > max || end < min || end > max || start > end) return null
    for (let current = start; current <= end; current += step) {
      allowed.add(current)
    }
  }

  return allowed
}

function parseCronFieldValue(value: string, aliases?: Record<string, number>) {
  const trimmed = value.trim().toLowerCase()
  if (aliases && trimmed in aliases) return aliases[trimmed]
  if (!/^\d+$/.test(trimmed)) return Number.NaN
  return Number.parseInt(trimmed, 10)
}

function cronWeekdayOf(date: Date) {
  return date.getDay()
}

function matchesCronDayOfWeek(value: number, allowed: Set<number>) {
  if (allowed.has(value)) return true
  return value === 0 && allowed.has(7)
}

function nextFromCron(schedule: string, base: Date): Date | null {
  const parts = schedule.trim().split(/\s+/)
  if (parts.length !== 5 && parts.length !== 6) return null
  const [secondPart, minutePart, hourPart, dayOfMonthPart, monthPart, dayOfWeekPart] = parts.length === 6
    ? parts
    : ['0', ...parts]
  const seconds = parseCronField(secondPart, 0, 59)
  const minutes = parseCronField(minutePart, 0, 59)
  const hours = parseCronField(hourPart, 0, 23)
  const daysOfMonth = parseCronField(dayOfMonthPart, 1, 31)
  const months = parseCronField(monthPart, 1, 12)
  const daysOfWeek = parseCronField(dayOfWeekPart, 0, 7, {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
  })
  if (!seconds || !minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null

  const isSecondPrecision = parts.length === 6
  const candidate = new Date(base)
  candidate.setMilliseconds(0)
  if (isSecondPrecision) {
    candidate.setSeconds(candidate.getSeconds() + 1)
  } else {
    candidate.setSeconds(0)
    candidate.setMinutes(candidate.getMinutes() + 1)
  }

  const maxAttempts = isSecondPrecision ? 366 * 24 * 60 * 60 : 366 * 24 * 60
  for (let i = 0; i < maxAttempts; i += 1) {
    if (
      seconds.has(candidate.getSeconds())
      && minutes.has(candidate.getMinutes())
      && hours.has(candidate.getHours())
      && daysOfMonth.has(candidate.getDate())
      && months.has(candidate.getMonth() + 1)
      && matchesCronDayOfWeek(cronWeekdayOf(candidate), daysOfWeek)
    ) {
      return candidate
    }
    if (isSecondPrecision) {
      candidate.setSeconds(candidate.getSeconds() + 1)
    } else {
      candidate.setMinutes(candidate.getMinutes() + 1)
    }
  }

  return null
}

function nextFromInterval(schedule: string, base: Date): Date | null {
  const normalized = schedule.toLowerCase()
  const match = normalized.match(/(?:每隔|每|every)\s*(\d+)\s*(分钟|分|minute|minutes|min|m|小时|hour|hours|h)/)
  if (!match) return null
  const amount = Number.parseInt(match[1], 10)
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = match[2]
  const ms = /小时|hour|hours|h/.test(unit) ? amount * 60 * 60_000 : amount * 60_000
  return new Date(base.getTime() + ms)
}

function nextFromNaturalLanguage(schedule: string, base: Date): Date | null {
  const time = parseTime(schedule)
  if (!time) return null
  const weekday = parseWeekday(schedule)
  if (weekday !== null) {
    let candidate = todayAt(time.hour, time.minute, base)
    for (let i = 0; i < 8; i += 1) {
      if (weekdayOf(candidate) === weekday && candidate.getTime() > base.getTime()) return candidate
      candidate.setDate(candidate.getDate() + 1)
    }
    return null
  }

  if (/每天|每日|every\s*day|daily/i.test(schedule)) {
    const candidate = todayAt(time.hour, time.minute, base)
    if (candidate.getTime() <= base.getTime()) candidate.setDate(candidate.getDate() + 1)
    return candidate
  }

  const onceAt = new Date(schedule)
  if (!Number.isNaN(onceAt.getTime()) && onceAt.getTime() > base.getTime()) return onceAt

  const candidate = todayAt(time.hour, time.minute, base)
  if (candidate.getTime() <= base.getTime()) candidate.setDate(candidate.getDate() + 1)
  return candidate
}

export function computeNextRunAt(schedule: string, from = new Date()): string | undefined {
  const trimmed = schedule.trim()
  if (!trimmed) return undefined
  const dateOnly = new Date(trimmed)
  if (!Number.isNaN(dateOnly.getTime()) && dateOnly.getTime() > from.getTime()) return dateOnly.toISOString()
  const next = nextFromCron(trimmed, from)
    ?? nextFromInterval(trimmed, from)
    ?? nextFromNaturalLanguage(trimmed, from)
  return next?.toISOString()
}

function broadcastTasksChanged() {
  const payload: ScheduledTasksChangedPayload = { tasks: listScheduledTasks() }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send('scheduled-tasks:changed', payload)
    }
  }
}

function broadcastAgentPromptCompleted(payload: ScheduledTaskAgentPromptCompletedPayload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send('scheduled-tasks:agent-prompt-completed', payload)
    }
  }
}

function clearTaskTimer(id: string) {
  const timer = timers.get(id)
  if (timer) clearTimeout(timer)
  timers.delete(id)
}

function clearAllTimers() {
  for (const id of timers.keys()) clearTaskTimer(id)
}

function scheduleTask(task: ScheduledTask) {
  clearTaskTimer(task.id)
  if (!task.enabled || !task.nextRunAt) return
  const delayMs = new Date(task.nextRunAt).getTime() - Date.now()
  if (!Number.isFinite(delayMs)) return
  const safeDelayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_DELAY_MS, delayMs))
  timers.set(task.id, setTimeout(() => {
    void runDueTask(task.id)
  }, safeDelayMs))
}

function rescheduleAll() {
  clearAllTimers()
  const tasks = listScheduledTasks()
  // console.log('tasks', tasks)
  let changed = false
  const nowDate = new Date()
  const nextTasks = tasks.map((task) => {
    if (!task.enabled) return task.nextRunAt ? { ...task, nextRunAt: undefined } : task
    const nextRunAt = task.nextRunAt && new Date(task.nextRunAt).getTime() > Date.now()
      ? task.nextRunAt
      : computeNextRunAt(task.schedule, nowDate)
    if (nextRunAt !== task.nextRunAt) changed = true
    return { ...task, nextRunAt }
  })
  if (changed) saveScheduledTasks(nextTasks)
  nextTasks.forEach(scheduleTask)
}

function taskResultMessage(log: ScheduledTaskRunLog) {
  return log.message.slice(0, 2000)
}

function taskNotificationPayload(task: ScheduledTask, message: string) {
  return {
    title: `定时任务已执行：${task.name}`,
    body: message.slice(0, 200),
    target: 'agent' as const,
  }
}

function pushTaskNotificationPayload(task: ScheduledTask, message: string) {
  return {
    title: `消息推送：${task.name}`,
    body: message.slice(0, 200),
    target: 'agent' as const,
  }
}

async function maybeNotifyTaskRun(task: ScheduledTask, message: string) {
  if (task.actionType === 'push' || task.notifyOnRun === false) return
  await showSystemNotification(taskNotificationPayload(task, message))
}

function escapeShellArg(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function expandHomePath(value: string) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return `${os.homedir()}${value.slice(1)}`
  return value
}

function normalizeShellActionPayload(payload: string) {
  const trimmed = payload.trim()
  const expanded = expandHomePath(trimmed)
  if (/\.sh$/i.test(expanded) && fs.existsSync(expanded) && fs.statSync(expanded).isFile()) {
    return `/bin/bash ${escapeShellArg(expanded)}`
  }
  return trimmed
}

async function executeTask(task: ScheduledTask): Promise<string> {
  if (task.actionType === 'openUrl') {
    const parsed = new URL(task.actionPayload)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http(s) URLs are supported')
    }
    await shell.openExternal(parsed.toString())
    return `Opened URL: ${parsed.toString()}`
  }

  if (task.actionType === 'push') {
    const content = task.actionPayload.trim()
    if (!content) throw new Error('Push content is required')
    const shown = await showSystemNotification(pushTaskNotificationPayload(task, content))
    if (!shown) throw new Error('Failed to show system notification')
    return content
  }

  if (task.actionType === 'workflow') {
    const workflowId = task.workflowId?.trim()
    if (!workflowId) throw new Error('Workflow is required for workflow tasks')
    const workflow = workflowService.getWorkflow(workflowId)
    if (!workflow) throw new Error('Workflow not found')
    // 引用方追加传入的参数（选填）；与开始节点运行参数在 runWorkflow 内部合并
    const extraInput = task.workflowInput?.trim()
      ? parseRunInputJson(task.workflowInput)
      : {}
    const run = await workflowService.runWorkflow(workflow, extraInput)
    return `Workflow ${run.status}: ${workflow.name}`
  }

  if (task.actionType === 'agentPrompt') {
    const targetProjectId = task.targetProjectId?.trim()
    if (!targetProjectId) throw new Error('Target project is required for agent prompt tasks')
    const project = getProject(targetProjectId)
    if (!project) throw new Error('Target project not found')

    // 追加到既有会话：会话已存在，不再新建，直接把这段 Prompt 作为新的一轮消息追加进去。
    if (task.agentPromptSessionMode === 'existing') {
      const sessionId = task.agentPromptSessionId?.trim()
      if (!sessionId) throw new Error('Target session is required for agent prompt tasks')
      const session = agentService.getSession(sessionId)
      if (!session) throw new Error('Target session not found')
      if (session.projectId !== project.id) throw new Error('Target session does not belong to the target project')
      if (agentService.isSessionRunning(sessionId)) {
        // 会话正在生成：不并发写入，避免把历史消息打乱或覆盖进行中的回合。
        throw new Error('Target session is busy, skipped this run')
      }
      const updated = await agentService.sendMessage(sessionId, { content: task.actionPayload })
      broadcastAgentPromptCompleted({
        taskId: task.id,
        projectId: project.id,
        sessionId: updated.id,
        sessionMode: 'existing',
      })
      return `Agent task appended to session ${updated.id} in project ${project.name}`
    }

    const sessionTitle = formatScheduledTaskRunSessionName(task.name)
    const session = agentService.createSession(project.id, sessionTitle)
    agentService.renameSession(session.id, sessionTitle)
    const updated = await agentService.sendMessage(session.id, { content: task.actionPayload })
    broadcastAgentPromptCompleted({
      taskId: task.id,
      projectId: project.id,
      sessionId: updated.id,
      sessionMode: 'new',
    })
    return `Agent task completed in project ${project.name}: ${updated.id}`
  }

  const command = normalizeShellActionPayload(task.actionPayload)
  const result = await runCommand(command, task.workingDirectory || os.homedir())
  const message = [
    `exit code: ${result.exitCode ?? 'unknown'}`,
    result.stdout ? `stdout:\n${result.stdout}` : '',
    result.stderr ? `stderr:\n${result.stderr}` : '',
  ].filter(Boolean).join('\n\n') || 'Command completed without output'
  if (result.exitCode !== 0) throw new Error(message)
  return message
}

async function runDueTask(taskId: string, options: { ignoreDisabled?: boolean } = {}) {
  const task = listScheduledTasks().find((item) => item.id === taskId)
  if (!task || (!task.enabled && !options.ignoreDisabled)) return
  clearTaskTimer(taskId)
  const scheduledAt = task.nextRunAt ? new Date(task.nextRunAt).getTime() : 0
  if (scheduledAt && scheduledAt - Date.now() > MIN_DELAY_MS) {
    scheduleTask(task)
    return
  }
  if (scheduledAt && Date.now() - scheduledAt > MAX_CATCH_UP_LATE_MS) {
    const nextRunAt = computeNextRunAt(task.schedule)
    patchScheduledTask(taskId, {
      nextRunAt,
      lastRunAt: now(),
      lastRunStatus: 'skipped',
      lastRunMessage: 'Skipped an overdue run after app resumed.',
    })
    await maybeNotifyTaskRun(task, 'Skipped an overdue run after app resumed.')
    appendScheduledTaskRunLog({
      id: crypto.randomUUID(),
      taskId,
      taskName: task.name,
      actionType: task.actionType,
      startedAt: now(),
      finishedAt: now(),
      status: 'skipped',
      message: 'Skipped an overdue run after app resumed.',
    })
    rescheduleAll()
    broadcastTasksChanged()
    return
  }

  if (runningTaskIds.has(taskId)) {
    const skippedMessage = 'Skipped because the previous run is still running.'
    await maybeNotifyTaskRun(task, skippedMessage)
    appendScheduledTaskRunLog({
      id: crypto.randomUUID(),
      taskId,
      taskName: task.name,
      actionType: task.actionType,
      startedAt: now(),
      finishedAt: now(),
      status: 'skipped',
      message: skippedMessage,
    })
    const nextRunAt = computeNextRunAt(task.schedule)
    patchScheduledTask(taskId, { nextRunAt })
    rescheduleAll()
    broadcastTasksChanged()
    return
  }

  const startedAt = now()
  runningTaskIds.add(taskId)
  patchScheduledTask(taskId, {
    lastRunAt: startedAt,
    lastRunStatus: 'running',
    lastRunMessage: 'Running...',
  })
  broadcastTasksChanged()

  try {
    const message = await executeTask(task)
    const finishedAt = now()
    const log: ScheduledTaskRunLog = {
      id: crypto.randomUUID(),
      taskId,
      taskName: task.name,
      actionType: task.actionType,
      startedAt,
      finishedAt,
      status: 'success',
      message,
    }
    appendScheduledTaskRunLog(log)
    const messagePreview = taskResultMessage(log)
    await maybeNotifyTaskRun(task, messagePreview)
    patchScheduledTask(taskId, {
      lastRunAt: finishedAt,
      lastRunStatus: 'success',
      lastRunMessage: messagePreview,
      nextRunAt: computeNextRunAt(task.schedule),
    })
  } catch (error) {
    const finishedAt = now()
    const message = error instanceof Error ? error.message : String(error)
    const log: ScheduledTaskRunLog = {
      id: crypto.randomUUID(),
      taskId,
      taskName: task.name,
      actionType: task.actionType,
      startedAt,
      finishedAt,
      status: 'failed',
      message,
    }
    appendScheduledTaskRunLog(log)
    const messagePreview = taskResultMessage(log)
    await maybeNotifyTaskRun(task, messagePreview)
    patchScheduledTask(taskId, {
      lastRunAt: finishedAt,
      lastRunStatus: 'failed',
      lastRunMessage: messagePreview,
      nextRunAt: computeNextRunAt(task.schedule),
    })
  } finally {
    runningTaskIds.delete(taskId)
    rescheduleAll()
    broadcastTasksChanged()
  }
}

export const scheduledTaskService = {
  start() {
    rescheduleAll()
    if (tickTimer) clearInterval(tickTimer)
    tickTimer = setInterval(rescheduleAll, CHECK_INTERVAL_MS)
  },

  stop() {
    if (tickTimer) clearInterval(tickTimer)
    tickTimer = null
    clearAllTimers()
  },

  listTasks() {
    rescheduleAll()
    return listScheduledTasks()
  },

  createTask(draft: ScheduledTaskDraft) {
    const task = createScheduledTask(draft)
    const next = patchScheduledTask(task.id, { nextRunAt: computeNextRunAt(task.schedule) }) ?? task
    rescheduleAll()
    broadcastTasksChanged()
    return next
  },

  updateTask(id: string, draft: ScheduledTaskDraft) {
    const task = updateScheduledTask(id, draft)
    const next = patchScheduledTask(task.id, { nextRunAt: computeNextRunAt(task.schedule) }) ?? task
    rescheduleAll()
    broadcastTasksChanged()
    return next
  },

  deleteTask(id: string) {
    clearTaskTimer(id)
    deleteScheduledTask(id)
    broadcastTasksChanged()
  },

  listRunLogs(taskId?: string) {
    return listScheduledTaskRunLogs(taskId)
  },

  async runTaskNow(id: string) {
    const task = listScheduledTasks().find((item) => item.id === id)
    if (!task) throw new Error('Scheduled task not found')
    const nextRunAt = new Date(Date.now() + MIN_DELAY_MS).toISOString()
    patchScheduledTask(id, { nextRunAt })
    await runDueTask(id, { ignoreDisabled: true })
    return listScheduledTasks().find((item) => item.id === id) ?? task
  },
}

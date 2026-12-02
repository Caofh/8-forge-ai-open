import type {
  ScheduledTask,
  ScheduledTaskActionType,
  ScheduledTaskDraft,
} from '../../../shared/scheduled-tasks/types'
import { stripScheduledTaskSessionNamePrefix } from '../../../shared/scheduled-tasks/constants'
import { listScheduledTasks } from '../../scheduled-tasks/storage'
import { listProjects } from '../project-storage'
import { findWorkflowForAgent, listAgentWorkflowCatalog } from '../../workflow/catalog'

/**
 * 定时任务的「增 / 删 / 改 / 读」—— Ai-agent 的四个内置工具。
 *
 * ── 为什么对 service 用动态 import ──────────────────────────────────────────
 * `scheduled-tasks/service` 静态引入 `agents/service`（Agent Prompt 动作要建会话、
 * 发消息），而 `agents/service` 又静态引入 `agents/tools/executor` —— 工具这一层再
 * 静态引回 service 就成环了。真实调用时才加载，环自然断掉（与 `workflow-invoke`
 * 处理 `workflow/service` 是同一套取舍）。
 *
 * 而且必须走 service 而不是只写 `storage`：创建 / 修改后要把任务真正排进定时器，
 * 并广播 `scheduled-tasks:changed` 让侧边栏立刻刷新。只落盘的话，任务要等下次
 * 重启（或 30 秒的 tick）才会被排上，用户会以为「没生效」。
 *
 * ── 时间写法 ──────────────────────────────────────────────────────────────
 * 弹窗里能填的一整套写法这里都收：Cron（`0 10 * * *`）与自然语言（`每天10:00`、
 * `每隔30分钟`、`每周一9点`）。用户原话里的「10点」「工作日9点」先经过
 * `normalizeScheduleInput` 对齐到调度器认得的写法，再交给调度器自己的
 * `computeNextRunAt` 试算一次 —— 能算出下一次触发时间才算数，算不出来就把
 * 常用写法回给模型，让它改口重试，而不是存下一条永远不会触发的任务。
 */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs)
      return asRecord(parsed)
    } catch {
      return {}
    }
  }
  return {}
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 布尔入参既可能是 true，也可能是 "true" / 1 / "yes"（模型写法不统一） */
function bool(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const normalized = String(value).trim().toLowerCase()
  if (['true', '1', 'yes', 'on', '启用', '是'].includes(normalized)) return true
  if (['false', '0', 'no', 'off', '停用', '否'].includes(normalized)) return false
  return undefined
}

function fail(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra })
}

function ok(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload })
}

/** 任务名在库里带「定时任务-」前缀（与侧边栏同一套命名规则），对模型回显时去掉更好读 */
function displayName(name: string) {
  return stripScheduledTaskSessionNamePrefix(name) || name
}

function normalize(value: string) {
  return stripScheduledTaskSessionNamePrefix(value).trim().toLowerCase()
}

/** ISO 时间 → 本地可读时间（模型拿到的是「2026年10月29日 10:00」而不是一串 Z 结尾的 UTC） */
function formatTime(value: string | undefined) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
}

/** error 里回给模型的常用时间写法：模型照着改一句就成，不必再猜格式 */
const SCHEDULE_EXAMPLES = [
  '每天10:00',
  '每天 09:30',
  '每隔30分钟',
  '每隔2小时',
  '每周一9点',
  '工作日9点',
  '0 10 * * *',
]

function scheduleHint() {
  return `支持 Cron（如 0 10 * * *，即每天 10:00）与自然语言（${SCHEDULE_EXAMPLES.slice(0, 6).join(' / ')}）。`
}

/** Cron 表达式：5 / 6 段、只含数字与 * , - / 且没有冒号 */
function looksLikeCron(value: string) {
  const trimmed = value.trim()
  if (/[:：]/.test(trimmed)) return false
  const parts = trimmed.split(/\s+/)
  return (parts.length === 5 || parts.length === 6) && /^[\d*\-,/\s]+$/.test(trimmed)
}

/**
 * 时间的口语写法 → 调度器认得的写法。
 *
 * 两点原因：
 *  1. 调度器的自然语言解析只认 `10:00` 这种冒号写法（`parseTime` 的正则是
 *     `(\d{1,2})[:：](\d{1,2})`），而用户说话是「每天10点」「9点半」——
 *     原话直接存下去时 `computeNextRunAt` 算不出下一次触发时间，任务看着
 *     建好了却永远不会响；
 *  2. `parseWeekday` 不认「工作日」（它只认周一…周日），落到下面会退化成
 *     「每天」——同样是静默跑错。
 *
 * 因此这里只做几步**确定性**改写（点 → 冒号、零点/中午 → 具体时刻、24 小时制
 * 换算、工作日 → cron `1-5`），其余写法（Cron、每隔 30 分钟、ISO 时间）一律原样透传。
 * 改写只是把用户口语对齐到调度器已有的能力，不改变「能不能识别」的判定标准。
 */
function normalizeScheduleInput(raw: string) {
  let value = raw.trim()
  if (!value || looksLikeCron(value)) return value

  value = value
    // 10点半 / 10 点 半 → 10:30
    .replace(/(\d{1,2})\s*点\s*半/g, '$1:30')
    // 10点30分 / 10点30 → 10:30
    .replace(/(\d{1,2})\s*点\s*(\d{1,2})\s*分?/g, (_, hour: string, minute: string) =>
      `${hour}:${minute.padStart(2, '0')}`)
    // 10点 → 10:00
    .replace(/(\d{1,2})\s*点/g, '$1:00')

  // 「零点」「中午」这类没有数字的说法（弹窗快捷项里就是这么写的）
  value = value
    .replace(/(?:零点|午夜)/g, '00:00')
    .replace(/中午/g, '12:00')

  // 「凌晨3:00」是 03:00；「早上」「上午」本身就是 24 小时制的小时数，只需去掉前缀
  value = value
    .replace(/凌晨\s*(\d{1,2}):(\d{2})/g, (_, hour: string, minute: string) => `${hour.padStart(2, '0')}:${minute}`)
    .replace(/(?:早上|上午|清晨)/g, '')

  // 「晚上8:00」说的是 20:00（12 小时制）；24 小时制里已经写了 20:00 的不动
  value = value.replace(/晚上\s*(\d{1,2}):(\d{2})/g, (_, hour: string, minute: string) => {
    const numeric = Number(hour)
    return `${numeric < 12 ? numeric + 12 : numeric}:${minute}`
  })

  // 「工作日9:00」「周一至周五 9:00」→ 0 9 * * 1-5（调度器不认这两种说法）
  const workday = /工作日|周一\s*(?:到|至|-|~|－)\s*周五/.test(value)
    ? value.match(/(\d{1,2}):(\d{2})/)
    : null
  if (workday) {
    return `${Number(workday[2])} ${Number(workday[1])} * * 1-5`
  }

  return value
}

function summarizeTask(task: ScheduledTask) {
  return {
    id: task.id,
    name: task.name,
    title: displayName(task.name),
    schedule: task.schedule,
    enabled: task.enabled,
    actionType: task.actionType,
    actionPayload: task.actionPayload,
    description: task.description,
    targetProjectId: task.targetProjectId || undefined,
    agentPromptSessionMode: task.actionType === 'agentPrompt' ? task.agentPromptSessionMode : undefined,
    agentPromptSessionId: task.actionType === 'agentPrompt' ? task.agentPromptSessionId || undefined : undefined,
    workflowId: task.actionType === 'workflow' ? task.workflowId || undefined : undefined,
    workflowInput: task.actionType === 'workflow' ? task.workflowInput || undefined : undefined,
    workingDirectory: task.workingDirectory || undefined,
    nextRunAt: task.nextRunAt,
    nextRunAtLocal: task.nextRunAt ? formatTime(task.nextRunAt) : undefined,
    lastRunAt: task.lastRunAt,
    lastRunAtLocal: task.lastRunAt ? formatTime(task.lastRunAt) : undefined,
    lastRunStatus: task.lastRunStatus,
    lastRunMessage: task.lastRunMessage ? task.lastRunMessage.slice(0, 300) : undefined,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

function catalogLines(tasks: ScheduledTask[]) {
  if (!tasks.length) return ['当前还没有任何定时任务。']
  return tasks.map((task) => {
    const state = task.enabled ? '启用' : '停用'
    const next = task.nextRunAt ? formatTime(task.nextRunAt) : '未排期'
    return `- ${displayName(task.name)}（id ${task.id}）｜${task.schedule}｜${task.actionType}｜${state}｜下次 ${next}`
  })
}

/** 按 id 或名字定位一条定时任务（名字忽略「定时任务-」前缀，支持片段） */
function resolveTask(
  query: string,
  tasks: ScheduledTask[],
): { task: ScheduledTask } | { error: string; candidates?: ScheduledTask[] } {
  const wanted = normalize(query)
  if (!wanted) return { error: '缺少任务名字或 id' }

  const byId = tasks.find((task) => task.id.toLowerCase() === query.trim().toLowerCase())
  if (byId) return { task: byId }

  /**
   * 名字全等匹配。定时任务允许同名（「喝水提醒」建两条不同时间很常见），
   * 此时**不能**随便挑第一条改 —— 那会静默改错用户的任务。返回歧义错误，
   * 让模型带上 id 再来一次。
   */
  const exact = tasks.filter((task) => normalize(task.name) === wanted)
  if (exact.length === 1) return { task: exact[0] }
  if (exact.length > 1) {
    const detail = exact
      .map((task) => `${task.id}（${task.schedule}${task.enabled ? '' : '，已停用'}）`)
      .join('、')
    return {
      error: `有 ${exact.length} 条任务都叫「${displayName(exact[0].name)}」，请用 id 指定要操作哪一条：${detail}`,
      candidates: exact,
    }
  }

  const partial = tasks.filter((task) => {
    const name = normalize(task.name)
    if (!name) return false
    // 单个字的名字（「水」「A」）几乎在任何句子里都出现，只允许全等匹配。
    return name.length >= 2 && (name.includes(wanted) || wanted.includes(name))
  })
  if (partial.length === 1) return { task: partial[0] }
  if (partial.length > 1) return { error: `找到 ${partial.length} 条名字相近的定时任务，请用精确名字或 id 再调用一次。`, candidates: partial }
  return { error: `没有找到匹配「${query}」的定时任务。` }
}

/* ------------------------------------------------------------- 动作类型 */

/**
 * 显式声明的动作类型（`actionType` / `action` / `type` / `kind`）。
 *
 * 除了库里的英文枚举，还认模型 / 用户常用的说法 ——「提醒」「通知」「跑命令」
 * 这些词落在 type 字段上时，按同义词收下来更顺手。
 */
function explicitActionType(args: Record<string, unknown>): ScheduledTaskActionType | null {
  const raw = text(args.actionType ?? args.action ?? args.type ?? args.kind).toLowerCase()
  if (!raw) return null
  if (['push', 'message', 'notification', 'notify', 'alert', '提醒', '通知', '推送', '消息推送'].includes(raw)) return 'push'
  if (['shell', 'command', 'script', 'cmd', '命令', '脚本', '执行命令'].includes(raw)) return 'shell'
  if (['openurl', 'open_url', 'url', 'browser', 'link', '打开网址', '网址', '打开url'].includes(raw)) return 'openUrl'
  if (['workflow', 'flow', '工作流', '执行工作流'].includes(raw)) return 'workflow'
  if (['agentprompt', 'agent_prompt', 'agent', 'prompt', 'ai', 'agent prompt', '智能体'].includes(raw)) return 'agentPrompt'
  return null
}

/**
 * 没写 actionType 时按「给了哪些字段」推断动作类型。
 *
 * 用户说「提醒我喝水」时通常不会想到 actionType 这个词，因此推断必须存在；
 * 但推断结果只在**字段本身带方向性**时才可信（url / command / workflow / project），
 * 单独一个 content 不足以说明是「消息推送」—— 它也可能是 Agent Prompt 的内容。
 */
function inferActionType(args: Record<string, unknown>): ScheduledTaskActionType | null {
  if (args.workflow !== undefined || args.workflowId !== undefined) return 'workflow'
  if (text(args.url)) return 'openUrl'
  if (text(args.project ?? args.targetProject ?? args.targetProjectId)) return 'agentPrompt'
  if (text(args.command ?? args.script)) return 'shell'
  if (text(args.content ?? args.message ?? args.reminder ?? args.text ?? args.prompt)) return 'push'
  return null
}

const ACTION_LABELS: Record<ScheduledTaskActionType, string> = {
  shell: 'Shell 命令',
  openUrl: '打开 URL',
  push: '消息推送',
  workflow: '打开工作流',
  agentPrompt: 'Agent Prompt',
}

/* ---------------------------------------------------------------- 依赖 */

/**
 * 动态加载调度服务。
 *
 * 一次调用会同时用到两样东西：`computeNextRunAt`（试算下一次触发时间）与
 * service 上的增删改（落盘 + 排定时器 + 广播刷新），它们来自同一个模块，
 * 因此只留一个入口。
 */
async function loadScheduledTask() {
  return await import('../../scheduled-tasks/service')
}

/* ----------------------------------------------------------------- read */

/**
 * 读取定时任务：给名字 / id 就返回这一条的完整配置与运行状态，留空则返回全部。
 *
 * 与 `read_workflow` 同一套取舍 —— 模型常常「知道要改哪一条，但不知道准确叫法」，
 * 先给目录比让用户重问一遍省事。
 */
export async function readScheduledTasksForAgent(rawArgs: unknown): Promise<string> {
  const args = readArgs(rawArgs)
  const query = text(args.task ?? args.taskId ?? args.name ?? args.id ?? args.query)

  // 读一次 listTasks（会顺带把 nextRunAt 算到最新），避免把过期排期回给模型。
  let tasks: ScheduledTask[] = []
  try {
    const { scheduledTaskService } = await loadScheduledTask()
    tasks = scheduledTaskService.listTasks()
  } catch {
    tasks = listScheduledTasks()
  }

  if (!query) {
    return ok({
      count: tasks.length,
      tasks: tasks.map(summarizeTask),
      hint: '要操作某一条时，把它的 name 或 id 传给 update_scheduled_task / delete_scheduled_task。',
    })
  }

  const resolved = resolveTask(query, tasks)
  if ('error' in resolved) {
    return fail(resolved.error, {
      candidates: resolved.candidates?.map(summarizeTask),
      catalog: catalogLines(tasks),
    })
  }

  const task = resolved.task
  const wantLogs = bool(args.logs ?? args.includeLogs) === true
  let logs: unknown
  if (wantLogs) {
    try {
      const { scheduledTaskService } = await loadScheduledTask()
      logs = scheduledTaskService.listRunLogs(task.id).slice(0, Math.max(1, Number(args.limit) || 10))
    } catch {
      logs = []
    }
  }

  return ok({
    task: summarizeTask(task),
    ...(logs ? { logs } : {}),
    hint: '要改它：只传要改的字段给 update_scheduled_task；要删它：delete_scheduled_task。',
  })
}

/* --------------------------------------------------------------- create */

/**
 * 把工具入参折成一份 `ScheduledTaskDraft`。
 *
 * `base` 是编辑时的原任务：没传的字段一律沿用原值 —— 「只改时间」不该把动作内容清空，
 * 这也是 `update_workflow` 那套「只传要改的部分」的同一语义。
 *
 * `forUpdate` 决定 `name` 的来源：编辑时 `name` 是**定位目标的查询词**（可能是片段），
 * 不能拿它改名，只有 `newName` / `title` 才是真的重命名。
 */
function draftFromArgs(
  args: Record<string, unknown>,
  base?: ScheduledTask,
  forUpdate = false,
): { draft: ScheduledTaskDraft } | { error: string } {
  const nameRaw = forUpdate
    ? text(args.newName ?? args.rename ?? args.title)
    : text(args.name ?? args.newName ?? args.title ?? args.task)
  const schedule = normalizeScheduleInput(text(args.schedule ?? args.cron ?? args.time ?? args.when ?? args.at))
  const description = args.description !== undefined
    ? text(args.description)
    : (base?.description ?? '')

  const explicitPayload = text(
    args.actionPayload ?? args.payload ?? args.content ?? args.message ?? args.reminder
      ?? args.command ?? args.script ?? args.url ?? args.prompt ?? args.text,
  )

  /**
   * 动作类型的取值顺序：
   *  1. 显式写了 actionType / type 等字段 → 它说了算；
   *  2. 编辑场景 → 沿用原任务的动作类型（改个时间不该顺手把 Shell 改成推送）；
   *  3. 新建场景 → 按字段推断，再兜底为消息推送（「提醒我喝水」就是这种）。
   */
  const declared = explicitActionType(args)
  const actionType = declared
    ?? (base ? base.actionType : (inferActionType(args) ?? 'push'))

  /**
   * 动作载荷：没显式给就沿用原任务（编辑场景下「只改时间」不该把内容清空）。
   *
   * 但类型被改成另一种时不能沿用 —— 原来的推送文字不该变成一条 Shell 命令。
   */
  const keepBasePayload = !explicitPayload && base && base.actionType === actionType
  const actionPayload = explicitPayload || (keepBasePayload ? base?.actionPayload ?? '' : '')

  const targetProjectRaw = text(args.project ?? args.targetProject ?? args.targetProjectId)
  let targetProjectId = base?.targetProjectId ?? ''
  if (targetProjectRaw) {
    const projects = listProjects()
    const hit = projects.find((project) => project.id === targetProjectRaw)
      ?? projects.find((project) => project.name.trim() === targetProjectRaw)
      ?? (() => {
        const keyword = targetProjectRaw.toLowerCase()
        const partial = projects.filter((project) => project.name.toLowerCase().includes(keyword))
        return partial.length === 1 ? partial[0] : undefined
      })()
    if (!hit) {
      return {
        error: [
          `没有找到项目「${targetProjectRaw}」。`,
          projects.length ? '当前可用的项目：' : '当前还没有任何项目。',
          ...projects.map((project) => `- ${project.name}（id ${project.id}）`),
        ].join('\n'),
      }
    }
    targetProjectId = hit.id
  }

  const workflowRaw = text(args.workflow ?? args.workflowId)
  let workflowId = base?.workflowId ?? ''
  if (workflowRaw) {
    const found = findWorkflowForAgent(workflowRaw)
    if (!found.workflow) {
      const names = listAgentWorkflowCatalog().map((item) => `- ${item.name}（id ${item.id}）`)
      return {
        error: [
          `没有找到工作流「${workflowRaw}」。`,
          names.length ? '当前可用的工作流：' : '当前还没有任何保存的工作流。',
          ...names,
        ].join('\n'),
      }
    }
    workflowId = found.workflow.id
  }

  const workflowInputRaw = args.workflowInput ?? args.input
  const workflowInput = workflowInputRaw === undefined
    ? (base?.workflowInput ?? '')
    : typeof workflowInputRaw === 'string'
      ? workflowInputRaw
      : JSON.stringify(workflowInputRaw ?? {}, null, 2)

  return {
    draft: {
      name: nameRaw || base?.name || '',
      schedule: schedule || base?.schedule || '',
      description,
      enabled: bool(args.enabled ?? args.enable ?? args.active) ?? (base ? base.enabled : true),
      notifyOnRun: bool(args.notifyOnRun ?? args.notify) ?? (base ? base.notifyOnRun : true),
      actionType,
      actionPayload,
      targetProjectId,
      agentPromptSessionMode: text(args.agentPromptSessionMode) === 'existing'
        ? 'existing'
        : (base?.agentPromptSessionMode ?? 'new'),
      agentPromptSessionId: text(args.agentPromptSessionId) || base?.agentPromptSessionId || '',
      workflowId,
      workflowInput,
      workingDirectory: args.workingDirectory !== undefined
        ? text(args.workingDirectory)
        : (base?.workingDirectory ?? ''),
    },
  }
}

/** 动作与载荷的匹配校验（与弹窗里 validateDraft 的规则一致；少一条就会被存成跑不起来的任务） */
function validateDraft(draft: ScheduledTaskDraft): string | null {
  if (!draft.name.trim()) return '任务名称（name）不能为空，例如「喝水提醒」。'
  if (!draft.schedule.trim()) return `执行时间（schedule）不能为空。${scheduleHint()}`
  if (draft.actionType === 'workflow') {
    if (!draft.workflowId?.trim()) return '工作流任务需要 workflow（工作流名字或 id）。'
    return null
  }
  if (!draft.actionPayload.trim()) {
    if (draft.actionType === 'push') return '消息推送需要 content（要推送的文字），例如「该喝水了」。'
    if (draft.actionType === 'shell') return 'Shell 任务需要 command 或 actionPayload（要执行的命令）。'
    if (draft.actionType === 'openUrl') return '打开 URL 任务需要 url（http/https 地址）。'
    return 'Agent Prompt 任务需要 prompt（要发给 Agent 的内容）。'
  }
  if (draft.actionType === 'agentPrompt' && !draft.targetProjectId?.trim()) {
    return 'Agent Prompt 任务需要 project（目标项目名字或 id）。'
  }
  if (draft.actionType === 'openUrl' && !/^https?:\/\//i.test(draft.actionPayload.trim())) {
    return '打开 URL 任务的地址必须是 http:// 或 https:// 开头。'
  }
  return null
}

/**
 * 新建一条定时任务。
 *
 * 时间写法与弹窗完全一致（Cron 或自然语言），合法的判断标准只有一条：
 * 调度器能算出下一次触发时间。存下一条算不出时间的任务，等于给用户一个
 * 「看起来建好了、却永远不会响」的提醒。
 */
export async function createScheduledTaskForAgent(rawArgs: unknown): Promise<string> {
  const args = readArgs(rawArgs)
  const built = draftFromArgs(args)
  if ('error' in built) return fail(built.error, { hint: scheduleHint() })

  const draft = built.draft
  const invalid = validateDraft(draft)
  if (invalid) return fail(invalid, { hint: scheduleHint() })

  const scheduler = await loadScheduledTask()
  const nextRunAt = scheduler.computeNextRunAt(draft.schedule)
  if (!nextRunAt) {
    return fail(`无法识别执行时间「${draft.schedule}」。${scheduleHint()}`, { examples: SCHEDULE_EXAMPLES })
  }

  // 名字重复不是错误 —— 定时任务允许同名（弹窗也不拦），但要让模型知道
  const duplicate = listScheduledTasks().filter((task) => normalize(task.name) === normalize(draft.name))
  try {
    const task = scheduler.scheduledTaskService.createTask(draft)
    return ok({
      task: summarizeTask(task),
      actionLabel: ACTION_LABELS[task.actionType],
      duplicateOf: duplicate.map((item) => item.id),
      message: `已创建定时任务「${displayName(task.name)}」：${task.schedule}（${ACTION_LABELS[task.actionType]}）`,
      hint: task.enabled
        ? `已启用，下一次触发时间 ${formatTime(task.nextRunAt ?? nextRunAt)}。`
        : '当前是停用状态（enabled=false），要它自动跑请用 update_scheduled_task 打开。',
    })
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

/* --------------------------------------------------------------- update */

/**
 * 修改一条已保存的定时任务。
 *
 * 语义与 `update_workflow` 一致：只传要改的字段，其余保持原样。
 * 「只改时间」这类调用不该把动作内容清空，因此 `draftFromArgs` 会拿原任务兜底。
 */
export async function updateScheduledTaskForAgent(rawArgs: unknown): Promise<string> {
  const args = readArgs(rawArgs)
  const query = text(args.task ?? args.taskId ?? args.name ?? args.id ?? args.target)
  if (!query) {
    const tasks = listScheduledTasks()
    return fail('task is required（要修改的任务名字或 id）', { catalog: catalogLines(tasks) })
  }

  const tasks = listScheduledTasks()
  const resolved = resolveTask(query, tasks)
  if ('error' in resolved) {
    return fail(resolved.error, {
      candidates: resolved.candidates?.map(summarizeTask),
      catalog: catalogLines(tasks),
    })
  }

  const current = resolved.task
  const built = draftFromArgs(args, current, true)
  if ('error' in built) return fail(built.error, { hint: scheduleHint() })

  const draft = built.draft
  const invalid = validateDraft(draft)
  if (invalid) return fail(invalid, { hint: scheduleHint() })

  const scheduler = await loadScheduledTask()
  const nextRunAt = scheduler.computeNextRunAt(draft.schedule)
  if (!nextRunAt) {
    return fail(`无法识别执行时间「${draft.schedule}」。${scheduleHint()}`, { examples: SCHEDULE_EXAMPLES })
  }

  try {
    const task = scheduler.scheduledTaskService.updateTask(current.id, draft)
    return ok({
      task: summarizeTask(task),
      message: `已更新定时任务「${displayName(task.name)}」`,
      hint: task.enabled
        ? `下一次触发时间 ${formatTime(task.nextRunAt ?? nextRunAt)}。`
        : '当前是停用状态（enabled=false）。',
    })
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

/* --------------------------------------------------------------- delete */

/** 删除一条定时任务（不可恢复，只在用户明确要求删除时调用） */
export async function deleteScheduledTaskForAgent(rawArgs: unknown): Promise<string> {
  const args = readArgs(rawArgs)
  const query = text(args.task ?? args.taskId ?? args.name ?? args.id)
  if (!query) {
    const tasks = listScheduledTasks()
    return fail('task is required（要删除的任务名字或 id）', { catalog: catalogLines(tasks) })
  }

  const tasks = listScheduledTasks()
  const resolved = resolveTask(query, tasks)
  if ('error' in resolved) {
    return fail(resolved.error, {
      candidates: resolved.candidates?.map(summarizeTask),
      catalog: catalogLines(tasks),
    })
  }

  const task = resolved.task
  try {
    const { scheduledTaskService } = await loadScheduledTask()
    scheduledTaskService.deleteTask(task.id)
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }

  return ok({
    id: task.id,
    name: task.name,
    message: `已删除定时任务「${displayName(task.name)}」（原计划 ${task.schedule}）`,
  })
}

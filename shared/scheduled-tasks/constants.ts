export const SCHEDULED_TASK_SESSION_NAME_PREFIX = '定时任务-'

export function stripScheduledTaskSessionNamePrefix(name: string) {
  let next = name.trim()
  while (next.startsWith(SCHEDULED_TASK_SESSION_NAME_PREFIX)) {
    next = next.slice(SCHEDULED_TASK_SESSION_NAME_PREFIX.length).trim()
  }
  return next
}

export function formatScheduledTaskSessionName(name: string) {
  const userName = stripScheduledTaskSessionNamePrefix(name)
  return userName
    ? `${SCHEDULED_TASK_SESSION_NAME_PREFIX}${userName}`
    : SCHEDULED_TASK_SESSION_NAME_PREFIX
}

function padDatePart(value: number) {
  return String(value).padStart(2, '0')
}

export function formatScheduledTaskRunTimestamp(date = new Date()) {
  const year = date.getFullYear()
  const month = padDatePart(date.getMonth() + 1)
  const day = padDatePart(date.getDate())
  const hour = padDatePart(date.getHours())
  const minute = padDatePart(date.getMinutes())
  const second = padDatePart(date.getSeconds())
  return `${year}/${month}/${day}-${hour}:${minute}:${second}`
}

export function formatScheduledTaskRunSessionName(name: string, date = new Date()) {
  return `${formatScheduledTaskSessionName(name)}[${formatScheduledTaskRunTimestamp(date)}]`
}

/** 默认保留最近 7 天的模型调用日志 */
export const LOG_RETENTION_DAYS = 7

export function getLogRetentionCutoff(retentionDays = LOG_RETENTION_DAYS): Date {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
  const cutoff = new Date(`${today}T00:00:00+08:00`)
  cutoff.setDate(cutoff.getDate() - (retentionDays - 1))
  return cutoff
}

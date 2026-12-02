/**
 * 耗时文案格式化。
 *
 * 单位随累加值切换并**保留低一级单位**：不足 1 分钟 → 秒；之后 → 分+秒；再往后 → 小时+分+秒。
 *
 * 单列一个模块的原因：同一套阈值口径有两处消费方——「进行中」的过程面板计时器
 * （见 components/agent/ProcessElapsedTimer.vue）与「已结束」的助手消息底部耗时。
 * 若各写一份，阈值或取整方式一旦改动就会两处不一致，用户会看到同一轮任务
 * 在过程面板与消息底部显示成不同的单位。
 *
 * 早先消息底部只显示主单位（1 分 3 秒 → 「1 分」），现已统一为带低一级单位：
 * 与进行中的计时器同形，避免同一轮任务「跑的时候显示 1 分 3 秒、结束时变成 1 分」
 * 看起来像被抹掉了两位精度。因此这里只保留一个导出函数。
 *
 * 秒数一律按模取余（`total % 60`），保证三个单位之间自洽，
 * 不会出现「1 小时 62 分」这类进位残留。
 */

/** i18n 翻译函数的最小签名：本模块只用到带命名参数的普通 key。 */
type Translate = (key: string, named: Record<string, number>) => string

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600

/** 秒数 → 耗时文案（含单位，带低一级单位：分+秒 / 小时+分+秒）。 */
export function formatDurationText(t: Translate, totalSeconds: number): string {
  // 非法输入（NaN / Infinity）按 0 处理：调用方可能直接传入解析失败的时间戳差值。
  const safe = Number.isFinite(totalSeconds) ? totalSeconds : 0
  const total = Math.max(0, Math.floor(safe))
  const seconds = total % SECONDS_PER_MINUTE
  if (total < SECONDS_PER_MINUTE) return t('agent.processElapsedSeconds', { count: seconds })
  const minutes = Math.floor(total / SECONDS_PER_MINUTE)
  if (total < SECONDS_PER_HOUR) return t('agent.processElapsedMinutesSeconds', { minutes, seconds })
  return t('agent.processElapsedHoursMinutesSeconds', {
    hours: Math.floor(total / SECONDS_PER_HOUR),
    minutes: minutes % SECONDS_PER_MINUTE,
    seconds,
  })
}

import type { ModelUsagePeriod, ModelUsageStats } from '../../shared/agents/model-usage'
import { readSqliteModelUsageStats } from './model-log-db'

/**
 * 兼容旧入口：统一改为读取 SQLite 模型调用统计。
 *
 * 这里保留该文件，避免其他历史引用报错；实际实现已切换为 SQLite。
 */
export async function readModelUsageStats(period: ModelUsagePeriod = 'day'): Promise<ModelUsageStats> {
  return await readSqliteModelUsageStats(period)
}

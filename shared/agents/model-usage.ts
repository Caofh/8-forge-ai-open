export type ModelUsagePeriod = 'day' | 'week' | 'month'

export type ModelUsageSortKey = 'tokens' | 'calls' | 'latency' | 'successRate'

export type ModelUsageBucket = {
  key: string
  label: string
  start: string
  end: string
  calls: number
  success: number
  failed: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalLatencyMs: number
  avgLatencyMs: number
}

export type ModelUsageModelSummary = {
  modelId: string
  protocol?: string
  calls: number
  success: number
  failed: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalLatencyMs: number
  avgLatencyMs: number
}

export type ModelUsageCallTypeSummary = {
  callType: string
  calls: number
  success: number
  failed: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  totalLatencyMs: number
  avgLatencyMs: number
}

export type ModelUsageStats = {
  generatedAt: string
  period: ModelUsagePeriod
  range: {
    start: string
    end: string
  }
  totals: {
    calls: number
    success: number
    failed: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    totalLatencyMs: number
    avgLatencyMs: number
    successRate: number
    callTypes: number
    models: number
  }
  buckets: ModelUsageBucket[]
  byModel: ModelUsageModelSummary[]
  byCallType: ModelUsageCallTypeSummary[]
}

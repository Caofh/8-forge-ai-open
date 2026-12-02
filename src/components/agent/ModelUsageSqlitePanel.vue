<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { bridge } from "@/bridge";
import type { ModelUsageStats } from "@shared/agents/model-usage";

const loading = ref(false);
const error = ref("");
const stats = ref<ModelUsageStats | null>(null);
const statsAll = ref<ModelUsageStats | null>(null);

const callTypeLabels: Record<string, string> = {
  agent_chat: "主会话",
  side_chat: "侧边子会话",
  parallel_requirement: "多需求隔离",
  preset_ai_task: "预置 AI 任务",
  git_commit_message: "Git Commit 生成",
  branch_name: "分支名生成",
  ai_translation: "AI 翻译",
  technical_doc: "技术文档沉淀",
  unknown: "未知来源",
};

// const bucketCounts = [2, 4, 6, 7]
const bucketCounts = [1, 2, 3, 4, 5, 6, 7];
let refreshSeq = 0;
let statsAnimationFrame = 0;
const statsAnimationDuration = 650;
// 每根柱子完成后再启动下一根，避免柱状图同步起落。
const trendBarAnimationDuration = 220;
const trendBarStagger = trendBarAnimationDuration;
const displayStats = ref<ModelUsageStats | null>(null);
const trendBarProgress = ref<Record<string, number>>({});
const trendBuckets = computed(() => {
  const source = statsAll.value?.buckets ?? [];
  if (source.length >= 7) return source.slice(-7);

  const padding = Array.from({ length: 7 - source.length }, (_, index) => ({
    key: `__trend-placeholder-${index}`,
    label: "",
    start: "",
    end: "",
    calls: 0,
    success: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
  }));

  return [...padding, ...source];
});

const maxBucketTokens = computed(() =>
  Math.max(1, ...trendBuckets.value.map((item) => item.totalTokens), 0),
);
const maxModelTokens = computed(() =>
  Math.max(
    1,
    ...(displayStats.value?.byModel.map((item) => item.totalTokens) ?? []),
    0,
  ),
);

function formatNumber(value?: number) {
  return new Intl.NumberFormat("zh-CN").format(Math.round(value ?? 0));
}

function formatMs(value?: number) {
  const ms = value ?? 0;
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
  return `${Math.round(ms)}ms`;
}

function successRate(success: number, calls: number) {
  if (!calls) return "0%";
  return `${Math.round((success / calls) * 1000) / 10}%`;
}

function barWidth(value: number, total: number) {
  return `${Math.max(4, Math.round((value / total) * 100))}%`;
}

function trendBarHeight(value: number, total: number, key: string) {
  const progress = key.startsWith("__trend-placeholder-")
    ? 1
    : (trendBarProgress.value[key] ?? 0);
  const percent = total > 0 ? (value / total) * 100 * progress : 0;
  return `${Math.max(2, Math.round(percent))}%`;
}

function easeOutCubic(progress: number) {
  return 1 - Math.pow(1 - progress, 3);
}

function getStatsItemKey(value: unknown) {
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  return String(item.key ?? item.modelId ?? item.callType ?? "");
}

function animateValue(
  fromValue: unknown,
  toValue: unknown,
  progress: number,
): unknown {
  if (typeof toValue === "number") {
    const start = typeof fromValue === "number" ? fromValue : 0;
    return start + (toValue - start) * progress;
  }

  if (Array.isArray(toValue)) {
    const source = Array.isArray(fromValue) ? fromValue : [];
    return toValue.map((item, index) => {
      const itemKey = getStatsItemKey(item);
      const sourceItem = itemKey
        ? source.find((candidate) => getStatsItemKey(candidate) === itemKey)
        : source[index];
      return animateValue(sourceItem, item, progress);
    });
  }

  if (toValue && typeof toValue === "object") {
    const source =
      fromValue && typeof fromValue === "object"
        ? (fromValue as Record<string, unknown>)
        : {};
    return Object.fromEntries(
      Object.entries(toValue as Record<string, unknown>).map(([key, value]) => [
        key,
        animateValue(source[key], value, progress),
      ]),
    );
  }

  return toValue;
}

function trendBucketKeys(source: ModelUsageStats["buckets"]) {
  const buckets = source ?? [];
  if (buckets.length >= 7) return buckets.slice(-7).map((bucket) => bucket.key);
  return [
    ...Array.from({ length: 7 - buckets.length }, (_, index) => `__trend-placeholder-${index}`),
    ...buckets.map((bucket) => bucket.key),
  ];
}

function animateStats(nextStats: ModelUsageStats) {
  const startStats = displayStats.value;
  const bucketKeys = trendBucketKeys(nextStats.buckets);

  cancelAnimationFrame(statsAnimationFrame);
  trendBarProgress.value = Object.fromEntries(
    bucketKeys.map((key) => [key, 0]),
  );
  const startTime = performance.now();
  const totalAnimationDuration =
    trendBarAnimationDuration + Math.max(0, bucketKeys.length - 1) * trendBarStagger;

  const tick = (now: number) => {
    const elapsed = now - startTime;
    const progress = easeOutCubic(
      Math.min(1, elapsed / statsAnimationDuration),
    );
    const nextBarProgress = Object.fromEntries(
      bucketKeys.map((key, index) => {
        const barElapsed = elapsed - index * trendBarStagger;
        const barProgress = barElapsed <= 0
          ? 0
          : easeOutCubic(Math.min(1, barElapsed / trendBarAnimationDuration));
        return [key, barProgress];
      }),
    );
    trendBarProgress.value = nextBarProgress;
    displayStats.value = animateValue(
      startStats,
      nextStats,
      progress,
    ) as ModelUsageStats;
    if (elapsed < totalAnimationDuration) {
      statsAnimationFrame = requestAnimationFrame(tick);
    } else {
      trendBarProgress.value = Object.fromEntries(
        bucketKeys.map((key) => [key, 1]),
      );
      displayStats.value = nextStats;
    }
  };

  statsAnimationFrame = requestAnimationFrame(tick);
}

async function refresh() {
  const seq = ++refreshSeq;
  loading.value = true;
  error.value = "";
  try {
    let nextStatsResult: any = []
    for (const bucketCount of bucketCounts) {
      const nextStats = await bridge.agent.getModelUsageStatsSqlite(
        "day",
        bucketCount,
      );
      if (seq !== refreshSeq) return;
      stats.value = nextStats;
      nextStatsResult = nextStats
    }
    statsAll.value = nextStatsResult;
  } catch (e) {
    if (seq !== refreshSeq) return;
    error.value = e instanceof Error ? e.message : String(e);
    stats.value = null;
  } finally {
    if (seq === refreshSeq) loading.value = false;
  }
}

watch(stats, (nextStats) => {
  if (nextStats) {
    animateStats(nextStats);
  } else {
    cancelAnimationFrame(statsAnimationFrame);
    trendBarProgress.value = {};
    displayStats.value = null;
  }
});

onMounted(() => {
  void refresh();
});

onBeforeUnmount(() => {
  cancelAnimationFrame(statsAnimationFrame);
});

defineExpose({ refresh });
</script>

<template>
  <div class="usage-panel">
    <header class="usage-toolbar">
      <div class="usage-title">
        <h3>Token 用量统计</h3>
        <p>
          统计本地模型调用的 token 消耗，先展示最近 2 天，再逐步补齐到最近 7
          天。
        </p>
      </div>
      <button
        type="button"
        class="usage-refresh"
        :disabled="loading"
        @click="refresh"
      >
        {{ loading ? "刷新中…" : "刷新" }}
      </button>
    </header>

    <div v-if="error" class="usage-error">{{ error }}</div>
    <div v-if="!stats && !loading && !error" class="usage-empty">
      暂无模型调用统计
    </div>

    <template v-if="displayStats">
      <section class="usage-kpis">
        <article>
          <span>总 Token</span>
          <strong>{{ formatNumber(displayStats.totals.totalTokens) }}</strong>
          <small
            >输入 {{ formatNumber(displayStats.totals.inputTokens) }} / 输出
            {{ formatNumber(displayStats.totals.outputTokens) }}</small
          >
        </article>
        <article>
          <span>调用次数</span>
          <strong>{{ formatNumber(displayStats.totals.calls) }}</strong>
          <small
            >成功 {{ formatNumber(displayStats.totals.success) }} / 失败
            {{ formatNumber(displayStats.totals.failed) }}</small
          >
        </article>
        <article>
          <span>成功率</span>
          <strong>{{ formatNumber(displayStats.totals.successRate) }}%</strong>
          <small
            >{{ formatNumber(displayStats.totals.models) }} 个模型 ·
            {{ formatNumber(displayStats.totals.callTypes) }} 种调用类型</small
          >
        </article>
        <article>
          <span>平均耗时</span>
          <strong>{{ formatMs(displayStats.totals.avgLatencyMs) }}</strong>
          <small>累计 {{ formatMs(displayStats.totals.totalLatencyMs) }}</small>
        </article>
      </section>

      <section class="usage-card usage-trend-card">
        <div class="usage-card-head">
          <div>
            <h3>Token 用量趋势</h3>
            <p>最近 7 天按天聚合模型调用的输入 / 输出 token。</p>
          </div>
        </div>
        <div class="usage-chart">
          <div
            v-for="bucket in trendBuckets"
            :key="bucket.key"
            class="usage-bar-col"
          >
            <div
              class="usage-bar-wrap"
              :data-tooltip="
                bucket.label
                  ? `${bucket.label} · ${formatNumber(bucket.totalTokens)} tokens · ${formatNumber(bucket.calls)} 次`
                  : ''
              "
            >
              <div
                class="usage-bar"
                :style="{
                  height: trendBarHeight(
                    bucket.totalTokens,
                    maxBucketTokens,
                    bucket.key,
                  ),
                }"
              >
                <!-- <span class="usage-bar-output" :style="{ height: bucket.totalTokens ? `${Math.round((bucket.outputTokens / bucket.totalTokens) * 100)}%` : '0%' }"></span> -->
              </div>
            </div>
            <div class="usage-bar-label">{{ bucket.label }}</div>
          </div>
        </div>
      </section>

      <section class="usage-grid">
        <article class="usage-card">
          <div class="usage-card-head">
            <div>
              <h3>各模型 Token / 耗时</h3>
              <p>按模型汇总 token、调用次数、成功失败和平均耗时。</p>
            </div>
          </div>
          <div v-if="!displayStats.byModel.length" class="usage-empty small">
            暂无模型数据
          </div>
          <div v-else class="usage-model-list">
            <div
              v-for="model in displayStats.byModel"
              :key="model.modelId"
              class="usage-model-row"
            >
              <div class="usage-model-main">
                <strong :title="model.modelId">{{ model.modelId }}</strong>
                <small
                  >{{ model.protocol || "model" }} ·
                  {{ formatNumber(model.calls) }} 次 · 成功率
                  {{ successRate(model.success, model.calls) }} · 平均
                  {{ formatMs(model.avgLatencyMs) }}</small
                >
              </div>
              <div class="usage-model-meter">
                <span
                  :style="{
                    width: barWidth(model.totalTokens, maxModelTokens),
                  }"
                ></span>
              </div>
              <div class="usage-model-count">
                <strong>{{ formatNumber(model.totalTokens) }}</strong>
                <small
                  >in {{ formatNumber(model.inputTokens) }} / out
                  {{ formatNumber(model.outputTokens) }}</small
                >
              </div>
            </div>
          </div>
        </article>

        <article class="usage-card">
          <div class="usage-card-head">
            <div>
              <h3>调用类型分布</h3>
              <p>统计有哪些功能调用过模型。</p>
            </div>
          </div>
          <div v-if="!displayStats.byCallType.length" class="usage-empty small">
            暂无调用类型数据
          </div>
          <div v-else class="usage-type-list">
            <div
              v-for="item in displayStats.byCallType"
              :key="item.callType"
              class="usage-type-row"
            >
              <div>
                <strong>{{
                  callTypeLabels[item.callType] ?? item.callType
                }}</strong>
                <small
                  >{{ formatNumber(item.calls) }} 次 · 失败
                  {{ formatNumber(item.failed) }} · 平均
                  {{ formatMs(item.avgLatencyMs) }}</small
                >
              </div>
              <span>{{ formatNumber(item.totalTokens) }}</span>
            </div>
          </div>
        </article>
      </section>
    </template>
  </div>
</template>

<style scoped>
.usage-panel {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  min-height: 0;
  height: 100%;
  overflow: auto;
  padding-right: 0.15rem;
}

.usage-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  flex-shrink: 0;
}

.usage-title h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 16px;
}

.usage-title p {
  margin: 0.3rem 0 0;
  color: var(--text-muted);
  font-size: 12px;
}

.usage-refresh {
  padding: 0.42rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-weight: 750;
}

.usage-kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.65rem;
}

.usage-kpis article,
.usage-card {
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 16px;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.88),
    rgba(250, 246, 239, 0.74)
  );
  box-shadow: var(--shadow-raised-sm);
}

.usage-kpis article {
  padding: 0.85rem;
}

.usage-kpis span,
.usage-kpis small,
.usage-card p,
.usage-model-row small,
.usage-type-row small {
  color: var(--text-muted);
}

.usage-kpis span {
  font-size: var(--text-xs);
  font-weight: 800;
}

.usage-kpis strong {
  display: block;
  margin: 0.25rem 0;
  color: var(--text-heading);
  font-size: 21.5px;
}

.usage-kpis small {
  font-size: 11.5px;
  font-weight: 650;
}

.usage-card {
  padding: 0.95rem;
}

.usage-card-head {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.75rem;
}

.usage-card h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 15.5px;
}

.usage-card p {
  margin: 0.25rem 0 0;
  font-size: 12px;
}

.usage-chart {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(2rem, 1fr));
  gap: 0.42rem;
  align-items: end;
  height: 11rem;
  padding: 0.5rem 0.2rem 0;
}

.usage-bar-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.35rem;
  height: 100%;
}

.usage-bar-wrap {
  position: relative;
  flex: 1;
  display: flex;
  align-items: end;
  width: 100%;
  min-height: 0;
}

.usage-bar-wrap:hover::after {
  content: attr(data-tooltip);
  position: absolute;
  left: 50%;
  top: -0.35rem;
  z-index: 5;
  box-sizing: border-box;
  max-width: 100%;
  padding: 0.34rem 0.48rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 8px;
  background: rgba(55, 45, 35, 0.92);
  color: #fffaf2;
  box-shadow: 0 8px 18px rgba(56, 44, 31, 0.16);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.35;
  /* overflow-wrap: anywhere; */
  pointer-events: none;
  text-align: center;
  transform: translate(-50%, -100%);
  white-space: normal;
}

.usage-bar-wrap[data-tooltip=""]:hover::after {
  display: none;
}

.usage-bar {
  position: relative;
  width: 100%;
  min-height: 2px;
  overflow: hidden;
  border-radius: 20px 20px 0 0;
  background: linear-gradient(180deg, #dcc5a3, #b8956a);
  box-shadow: 0 8px 16px rgba(184, 149, 106, 0.18);
  will-change: height;
}

.usage-bar-output {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(143, 103, 70, 0.62);
  transition: height 650ms cubic-bezier(0.22, 1, 0.36, 1);
}

.usage-bar-label {
  max-width: 100%;
  height: 15px;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(16rem, 0.8fr);
  gap: 0.85rem;
  min-height: 0;
}

.usage-model-list,
.usage-type-list {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.usage-model-row {
  display: grid;
  grid-template-columns: minmax(12rem, 1fr) max-content;
  grid-template-areas:
    "main count"
    "meter count";
  align-items: center;
  column-gap: 1rem;
  row-gap: 0.48rem;
  padding: 0.72rem 0.78rem;
  border: 1px solid rgba(184, 149, 106, 0.12);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.62);
}

.usage-model-main {
  grid-area: main;
  min-width: 0;
}

.usage-model-main strong {
  display: block;
  overflow: hidden;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-model-main small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-model-meter {
  grid-area: meter;
  width: 100%;
  height: 0.5rem;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
}

.usage-model-meter span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #d8bc91, #b8956a);
  transition: width 650ms cubic-bezier(0.22, 1, 0.36, 1);
}

.usage-model-count {
  grid-area: count;
  min-width: 9.5rem;
  width: 190px;
  text-align: right;
  white-space: nowrap;
}

.usage-model-count strong {
  display: block;
  color: var(--primary-hover);
}

.usage-type-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.64rem 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.12);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.62);
}

.usage-type-row strong,
.usage-type-row small {
  display: block;
}

.usage-type-row > span {
  color: var(--primary-hover);
  font-weight: 900;
  white-space: nowrap;
}

.usage-empty,
.usage-error {
  padding: 1.2rem;
  border: 1px dashed rgba(184, 149, 106, 0.28);
  border-radius: 14px;
  color: var(--text-muted);
  text-align: center;
  background: rgba(255, 255, 255, 0.42);
}

.usage-error {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.24);
  background: var(--danger-light);
}

.usage-empty.small {
  padding: 0.85rem;
}

@media (max-width: 900px) {
  .usage-kpis,
  .usage-grid {
    grid-template-columns: 1fr;
  }

  .usage-model-row {
    grid-template-columns: 1fr;
    grid-template-areas:
      "main"
      "meter"
      "count";
  }

  .usage-model-count {
    min-width: 0;
    text-align: left;
  }
}
</style>

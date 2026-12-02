<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import {
  formatModelLogDisplayTime,
  type ModelLogDaySummary,
  type ModelLogRound,
} from "@shared/agents/model-log";

const { t } = useI18n({ useScope: "global" });

const loading = ref(false);
const roundsLoading = ref(false);
const error = ref("");
const dates = ref<ModelLogDaySummary[]>([]);
const selectedDate = ref("");
const rounds = ref<ModelLogRound[]>([]);
const totalRounds = ref(0);
const expandedId = ref<string | null>(null);
const copiedKey = ref<string | null>(null);
const detailLoadingIds = ref(new Set<string>());
const currentPage = ref(1);
const pageSize = 10;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let loadRoundsSeq = 0;

const hasLogs = computed(() => dates.value.length > 0);
const totalPages = computed(() =>
  Math.max(1, Math.ceil(totalRounds.value / pageSize)),
);
const paginatedRounds = computed(() => rounds.value);
const paginationStart = computed(() =>
  totalRounds.value ? (currentPage.value - 1) * pageSize + 1 : 0,
);
const paginationEnd = computed(() =>
  Math.min(currentPage.value * pageSize, totalRounds.value),
);
const showPagination = computed(() => totalRounds.value > pageSize);

function copySectionKey(roundId: string, section: "request" | "response") {
  return `${roundId}:${section}`;
}

function isCopied(roundId: string, section: "request" | "response") {
  return copiedKey.value === copySectionKey(roundId, section);
}

function formatPayload(payload: unknown, raw: string) {
  if (payload && typeof payload === "object") {
    try {
      return JSON.stringify(payload, null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function copyPayload(
  roundId: string,
  section: "request" | "response",
  payload: unknown,
  raw: string,
) {
  const key = copySectionKey(roundId, section);
  const text = formatPayload(payload, raw);
  await bridge.app.copyText(text);
  copiedKey.value = key;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = null;
  }, 1500);
}

function formatTimestamp(iso: string) {
  return formatModelLogDisplayTime(iso);
}

function formatLatency(ms?: number) {
  return ms === undefined ? "—" : `${ms}ms`;
}

function formatTokenCount(value?: number) {
  if (!value) return "0";
  return new Intl.NumberFormat().format(value);
}

function totalTokens(round: ModelLogRound) {
  return (
    (round.tokenUsage?.inputTokens ?? 0) + (round.tokenUsage?.outputTokens ?? 0)
  );
}

function formatTokenUsage(round: ModelLogRound) {
  if (!round.tokenUsage) return "—";
  return formatTokenCount(totalTokens(round));
}

function statusLabel(round: ModelLogRound) {
  if (round.finishReason) return round.finishReason;
  if (round.response?.httpStatus) return `HTTP ${round.response.httpStatus}`;
  if (round.response) return "ok";
  return t("agent.modelLogsPending");
}

function isRoundLoading(id: string) {
  return detailLoadingIds.value.has(id);
}

function toggleRound(id: string) {
  const nextExpanded = expandedId.value === id ? null : id;
  expandedId.value = nextExpanded;
  if (nextExpanded) {
    void ensureRoundDetail(nextExpanded);
  }
}

async function ensureRoundDetail(roundId: string) {
  if (!roundId || detailLoadingIds.value.has(roundId)) return;
  const current = rounds.value.find((item) => item.id === roundId);
  if (!current) return;
  if (current.request.payload !== undefined || current.response?.payload !== undefined) return;

  detailLoadingIds.value.add(roundId);
  try {
    const detail = await bridge.agent.getModelLogRoundDetailSqlite(roundId);
    if (!detail) return;
    const index = rounds.value.findIndex((item) => item.id === roundId);
    if (index === -1) return;
    rounds.value[index] = {
      ...detail,
      index: current.index,
    };
  } finally {
    detailLoadingIds.value.delete(roundId);
  }
}

function goToPage(page: number) {
  const nextPage = Math.min(Math.max(page, 1), totalPages.value);
  if (currentPage.value === nextPage || roundsLoading.value) return;
  currentPage.value = nextPage;
  expandedId.value = null;
  void loadRounds(nextPage);
}

async function loadDates() {
  dates.value = await bridge.agent.listModelLogDatesSqlite();
  
  if (!dates.value.length) {
    selectedDate.value = "";
    rounds.value = [];
    totalRounds.value = 0;
    currentPage.value = 1;
    return;
  }
  if (
    !selectedDate.value ||
    !dates.value.some((item) => item.date === selectedDate.value)
  ) {
    selectedDate.value = dates.value[0].date;
  }
}

function selectDate(date: string) {
  if (selectedDate.value === date) return;
  currentPage.value = 1;
  selectedDate.value = date;
}

async function loadRounds(page = currentPage.value) {
  const date = selectedDate.value;
  const requestedPage = Math.min(Math.max(page, 1), totalPages.value);
  if (!date) {
    rounds.value = [];
    totalRounds.value = 0;
    currentPage.value = 1;
    return;
  }
  const seq = ++loadRoundsSeq;
  roundsLoading.value = true;
  try {
    const pageData = await bridge.agent.getModelLogRoundPageSqlite(
      date,
      requestedPage,
      pageSize,
    );

    if (seq !== loadRoundsSeq) return;
    rounds.value = pageData.rounds;
    totalRounds.value = pageData.total;
    currentPage.value = pageData.page;
    if (expandedId.value) {
      void ensureRoundDetail(expandedId.value);
    }
  } catch (e) {
    if (seq !== loadRoundsSeq) return;
    error.value = e instanceof Error ? e.message : String(e);
    rounds.value = [];
    totalRounds.value = 0;
    currentPage.value = 1;
  } finally {
    if (seq === loadRoundsSeq) roundsLoading.value = false;
  }
}

async function refresh() {
  loading.value = true;
  error.value = "";
  expandedId.value = null;
  currentPage.value = 1;
  loadRoundsSeq += 1;
  const previousDate = selectedDate.value;
  try {
    await loadDates();
    if (previousDate && dates.value.some((item) => item.date === previousDate))
      selectedDate.value = previousDate;
    rounds.value = [];
    totalRounds.value = 0;
    if (selectedDate.value) {
      await loadRounds(1);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

watch(selectedDate, (date, prev) => {
  if (date === prev) return;
  expandedId.value = null;
  currentPage.value = 1;
  rounds.value = [];
  totalRounds.value = 0;
  error.value = "";
  void loadRounds(1);
});

onMounted(() => {
  void refresh();
});

defineExpose({ refresh });
</script>

<template>
  <div class="sqlite-log-panel">
    <div class="sqlite-log-fixed">
      <div class="sqlite-log-toolbar">
        <span class="sqlite-log-badge">SQLite · modelLogs</span>
        <button
          type="button"
          class="sqlite-log-refresh"
          :disabled="loading"
          @click="refresh"
        >
          {{ loading ? t("common.loading") : t("agent.modelLogsRefresh") }}
        </button>
      </div>

      <div v-if="error" class="modal-error">
        {{ t("common.error", { message: error }) }}
      </div>

      <div v-if="hasLogs" class="sqlite-log-dates">
        <button
          v-for="item in dates"
          :key="item.date"
          type="button"
          class="sqlite-log-date-btn"
          :class="{ active: selectedDate === item.date }"
          @click.stop="selectDate(item.date)"
        >
          <span>{{ item.date }}</span>
          <span class="sqlite-log-date-count">{{ item.entryCount }}</span>
        </button>
      </div>
    </div>

    <div class="sqlite-log-scroll">
      <div v-if="!loading && !hasLogs" class="sqlite-log-empty">
        {{ t("agent.modelLogsSqliteEmpty") }}
      </div>
      <div
        v-else-if="selectedDate && !rounds.length && !loading && !roundsLoading"
        class="sqlite-log-empty"
      >
        {{ t("agent.modelLogsDayEmpty") }}
      </div>
      <div v-else-if="roundsLoading && !rounds.length" class="sqlite-log-empty">
        {{ t("common.loading") }}
      </div>
      <div v-else class="sqlite-log-list-wrap">
        <div class="sqlite-log-list">
          <article
            v-for="round in paginatedRounds"
            :key="round.id"
            class="sqlite-log-item"
            :class="{ expanded: expandedId === round.id }"
          >
            <button
              type="button"
              class="sqlite-log-item-header"
              :aria-expanded="expandedId === round.id"
              @click="toggleRound(round.id)"
            >
              <span class="sqlite-log-index">#{{ round.index }}</span>
              <span class="sqlite-log-main">
                <span class="sqlite-log-title-row">
                  <span class="sqlite-log-model">{{ round.modelId }}</span>
                  <span
                    v-if="round.userQuestion"
                    class="sqlite-log-question"
                    :title="round.userQuestion"
                    >{{ round.userQuestion }}</span
                  >
                </span>
                <span class="sqlite-log-meta">
                  <span>{{ formatTimestamp(round.timestamp) }}</span>
                  <span>{{ formatLatency(round.latencyMs) }}</span>
                  <span
                    v-if="round.sessionId"
                    class="sqlite-log-session"
                    :title="round.sessionId"
                    >{{ t("agent.modelLogsSessionId") }}
                    {{ round.sessionId }}</span
                  >
                  <span class="sqlite-log-token-usage"
                    >{{ t("agent.tokenUsage") }}
                    {{ formatTokenUsage(round) }}</span
                  >
                  <span class="sqlite-log-status">{{
                    statusLabel(round)
                  }}</span>
                </span>
              </span>
              <span class="sqlite-log-chevron" aria-hidden="true">{{
                expandedId === round.id ? "▾" : "▸"
              }}</span>
            </button>

            <div v-if="expandedId === round.id" class="sqlite-log-item-body">
              <div v-if="isRoundLoading(round.id)" class="sqlite-log-detail-loading">
                {{ t('common.loading') }}
              </div>

              <section class="sqlite-log-section">
                <header class="sqlite-log-section-title">
                  <span>{{ t("agent.modelLogsRequest") }}</span>
                  <button
                    type="button"
                    class="sqlite-log-copy-btn"
                    :disabled="isRoundLoading(round.id)"
                    @click.stop="
                      copyPayload(
                        round.id,
                        'request',
                        round.request.payload,
                        round.request.rawPayload,
                      )
                    "
                  >
                    {{
                      isCopied(round.id, "request")
                        ? t("agent.modelLogsCopied")
                        : t("agent.modelLogsCopy")
                    }}
                  </button>
                </header>
                <pre
                  class="sqlite-log-json-wrap"
                  @wheel.stop
                ><code class="sqlite-log-json">{{ formatPayload(round.request.payload, round.request.rawPayload) }}</code></pre>
              </section>

              <section v-if="round.response" class="sqlite-log-section">
                <header class="sqlite-log-section-title">
                  <span>{{ t("agent.modelLogsResponse") }}</span>
                  <button
                    type="button"
                    class="sqlite-log-copy-btn"
                    :disabled="isRoundLoading(round.id)"
                    @click.stop="
                      copyPayload(
                        round.id,
                        'response',
                        round.response.payload,
                        round.response.rawPayload,
                      )
                    "
                  >
                    {{
                      isCopied(round.id, "response")
                        ? t("agent.modelLogsCopied")
                        : t("agent.modelLogsCopy")
                    }}
                  </button>
                </header>
                <pre
                  class="sqlite-log-json-wrap"
                  @wheel.stop
                ><code class="sqlite-log-json">{{ formatPayload(round.response.payload, round.response.rawPayload) }}</code></pre>
              </section>
            </div>
          </article>
        </div>
      </div>
    </div>
    <div v-if="showPagination" class="sqlite-log-pagination">
      <span class="sqlite-log-pagination-info"
        >{{ paginationStart }}-{{ paginationEnd }} / {{ totalRounds }}</span
      >
      <div class="sqlite-log-pagination-actions">
        <button
          type="button"
          class="sqlite-log-page-btn"
          :disabled="currentPage <= 1"
          @click="goToPage(currentPage - 1)"
        >
          上一页
        </button>
        <span class="sqlite-log-page-current"
          >{{ currentPage }} / {{ totalPages }}</span
        >
        <button
          type="button"
          class="sqlite-log-page-btn"
          :disabled="currentPage >= totalPages"
          @click="goToPage(currentPage + 1)"
        >
          下一页
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sqlite-log-panel {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}
.sqlite-log-fixed {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  flex-shrink: 0;
}
.sqlite-log-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.sqlite-log-badge {
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 700;
}
.sqlite-log-refresh {
  padding: 0.35rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  box-shadow: none;
}
.sqlite-log-dates {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}
.sqlite-log-date-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.35rem 0.65rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  box-shadow: none;
}
.sqlite-log-date-btn.active {
  background: rgba(184, 149, 106, 0.16);
  border-color: rgba(184, 149, 106, 0.42);
  color: var(--text);
}
.sqlite-log-date-count {
  min-width: 1.1rem;
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.06);
  font-size: var(--text-xs);
  text-align: center;
}
.sqlite-log-scroll {
  flex: 1 1 0;
  min-height: 0;
  margin-top: 0.75rem;
  padding-right: 0.2rem;
  overflow: auto;
  overscroll-behavior: contain;
}
.sqlite-log-empty {
  padding: 2rem 1rem;
  text-align: center;
  color: var(--text-muted);
  font-size: var(--text-sm);
  border: 1px dashed rgba(184, 149, 106, 0.28);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.35);
}
.sqlite-log-list-wrap {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.sqlite-log-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.sqlite-log-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.35rem 0.1rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.sqlite-log-pagination-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}
.sqlite-log-page-btn {
  padding: 0.25rem 0.55rem;
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.75);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  box-shadow: none;
}
.sqlite-log-page-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.sqlite-log-page-current {
  min-width: 3.5rem;
  text-align: center;
  color: var(--text-secondary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.sqlite-log-item {
  flex-shrink: 0;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}
.sqlite-log-item-header {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.75rem;
  width: 100%;
  padding: 0.65rem 0.8rem;
  border: none;
  background: transparent;
  text-align: left;
  box-shadow: none;
}
.sqlite-log-item-header:active {
  transform: none;
}
.sqlite-log-index {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.sqlite-log-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}
.sqlite-log-title-row {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.55rem;
}
.sqlite-log-model {
  flex: 0 0 auto;
  max-width: 14rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text);
}
.sqlite-log-question {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 600;
}
.sqlite-log-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem 0.75rem;
  font-size: var(--text-xs);
  color: var(--text-muted);
}
.sqlite-log-session {
  display: inline-block;
  max-width: 13rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #64748b;
  font-weight: 600;
}
.sqlite-log-token-usage {
  color: #64748b;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.sqlite-log-status {
  color: var(--primary);
  font-weight: 600;
}
.sqlite-log-chevron {
  color: var(--text-faint);
  font-size: 13.5px;
}
.sqlite-log-item-body {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.8rem;
  border-top: 1px solid #e2e8f0;
}

.sqlite-log-detail-loading {
  padding: 0.4rem 0.55rem;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.sqlite-log-section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.35rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: #64748b;
}
.sqlite-log-copy-btn {
  padding: 0.15rem 0.45rem;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #fff;
  color: #475569;
  font-size: var(--text-xs);
  box-shadow: none;
}
.sqlite-log-json-wrap {
  display: block;
  max-height: 14rem;
  margin: 0;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 8px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
}
.sqlite-log-json {
  display: block;
  margin: 0;
  padding: 0.75rem 0.85rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  color: #1e293b;
  white-space: pre;
  background: transparent;
}
</style>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { bridgeClient } from "@/bridge/client";
import { useToast } from "@/composables/useToast";
import type {
  CacheClearLogsResidual,
  CacheClearLogsResult,
  CacheClearLogsSummary,
} from "@shared/agents/cache-clear";

const emit = defineEmits<{
  /** 日志数据已被清空：父级据此刷新用量 / 日志面板（会话与归档不受影响，无需清空） */
  cleared: [result: CacheClearLogsResult];
}>();

const { t } = useI18n({ useScope: "global" });
const toast = useToast();

const clearing = ref(false);
const error = ref("");
const lastResult = ref<CacheClearLogsResult | null>(null);
const confirmVisible = ref(false);
const summary = ref<CacheClearLogsSummary | null>(null);
/** 后台删库是否仍在进行：进行中时结果区展示「正在后台释放磁盘」 */
const pendingRelease = ref(false);
/** 后台删除完成后的残留规模（模型日志条数 / 运行时日志条数 / 剩余占用） */
const residual = ref<CacheClearLogsResidual | null>(null);

function messageFromError(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function formatCount(value: number) {
  return new Intl.NumberFormat("zh-CN").format(value ?? 0);
}

function formatBytes(bytes: number) {
  const value = Number(bytes) || 0;
  if (value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(value) / Math.log(1024)),
    units.length - 1,
  );
  const size = value / 1024 ** index;
  return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

/**
 * 取日志规模与保留规模速览。
 *
 * 后端全部走廉价查询（小表 COUNT、运行时日志表 MAX(rowid)、文件 stat），
 * 20G 级库也是毫秒级返回，因此面板打开即可拉到，不会拖慢进入详情。
 */
async function loadSummary() {
  try {
    summary.value = await bridge.agent.getCacheClearSummary();
  } catch (cause) {
    // 规模只是提示信息，取不到不阻断清理能力。
    console.warn("[cache-clear] failed to load summary:", cause);
    summary.value = null;
  }
}

/**
 * 后台删库完成（或界面重新进入面板时补推）的通知。
 *
 * 清理接口先返回结果，旧库文件的真实删除在后台跑；完成后主进程推送一次残留规模，
 * 这里据此把「正在后台释放」收敛为最终数字。
 */
function handleDiskReleased(payload: CacheClearLogsResidual) {
  residual.value = payload;
  pendingRelease.value = payload.releasing;
}

onMounted(() => {
  void loadSummary();
  // 清理完成时若渲染层尚未挂载监听，事件会丢失；改为每次进入面板兜底问一次真实状态。
  void bridge.agent
    .getCacheClearResidual()
    .then((payload) => {
      if (!lastResult.value) return;
      handleDiskReleased(payload);
    })
    .catch((cause) => {
      console.warn("[cache-clear] failed to load residual:", cause);
    });
  offDiskReleased = bridgeClient.on("agent:cache-clear-disk-released", handleDiskReleased);
});

let offDiskReleased: (() => void) | undefined;

onBeforeUnmount(() => {
  offDiskReleased?.();
  offDiskReleased = undefined;
});

async function openConfirm() {
  if (clearing.value) return;
  error.value = "";
  confirmVisible.value = true;
  if (!summary.value) void loadSummary();
}

function closeConfirm() {
  confirmVisible.value = false;
}

async function confirmClear() {
  if (clearing.value) return;
  confirmVisible.value = false;
  clearing.value = true;
  error.value = "";
  try {
    const result = await bridge.agent.clearCacheLogs();
    lastResult.value = result;
    residual.value = null;
    pendingRelease.value = result.pendingDiskRelease;
    toast.show(t("agent.cacheClearLogsDone"), "success", 3000);
    emit("cleared", result);
    // 后台删库可能已经结束（事件早于本次赋值到达），补问一次避免停在中间态。
    if (pendingRelease.value) {
      void bridge.agent
        .getCacheClearResidual()
        .then((payload) => {
          if (!payload.releasing) handleDiskReleased(payload);
        })
        .catch(() => {});
    }
    void loadSummary();
  } catch (cause) {
    error.value = messageFromError(cause);
    toast.show(error.value, "error", 3000);
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <div class="cache-panel">
    <section class="cache-card">
      <div class="cache-card-main">
        <h4>{{ t("agent.cacheClearLogsTitle") }}</h4>
        <p>{{ t("agent.cacheClearLogsDesc") }}</p>
        <ul class="cache-card-scope">
          <li>{{ t("agent.cacheClearLogsScopeModelLogs") }}</li>
          <li>{{ t("agent.cacheClearLogsScopeUsage") }}</li>
          <li>{{ t("agent.cacheClearLogsScopeRuntimeEvents") }}</li>
        </ul>
        <p v-if="summary" class="cache-card-size">
          {{
            t("agent.cacheClearLogsSummary", {
              size: formatBytes(summary.logBytes),
              modelLogs: formatCount(summary.modelLogRows),
              events: formatCount(summary.events),
            })
          }}
        </p>
        <p v-if="summary" class="cache-card-kept">
          {{
            t("agent.cacheClearLogsKept", {
              sessions: formatCount(summary.sessions),
              childSessions: formatCount(summary.childSessions),
              archived: formatCount(
                summary.archivedSessions + summary.archivedChildSessions,
              ),
            })
          }}
        </p>
        <p class="cache-card-hint">{{ t("agent.cacheClearLogsSummaryHint") }}</p>
        <p class="cache-card-warning">{{ t("agent.cacheClearLogsWarning") }}</p>
      </div>
      <button
        type="button"
        class="btn-danger cache-clear-btn"
        :disabled="clearing"
        @click="openConfirm"
      >
        {{ clearing ? t("agent.cacheClearLogsClearing") : t("agent.cacheClearLogsAll") }}
      </button>
    </section>

    <div v-if="error" class="cache-message cache-message-error">
      {{ error }}
    </div>
    <div
      v-else-if="lastResult"
      class="cache-message cache-message-success"
    >
      {{
        t("agent.cacheClearLogsResult", {
          modelLogs: formatCount(lastResult.modelLogRows),
          events: formatCount(lastResult.events),
          size: formatBytes(lastResult.reclaimedBytes),
        })
      }}
      <br />
      {{
        t("agent.cacheClearLogsResultKept", {
          sessions: formatCount(lastResult.sessions),
          childSessions: formatCount(lastResult.childSessions),
          archived: formatCount(
            lastResult.archivedSessions + lastResult.archivedChildSessions,
          ),
        })
      }}
      <br />
      <template v-if="pendingRelease">
        {{ t("agent.cacheClearLogsReleasingDisk") }}
      </template>
      <template v-else-if="residual">
        {{
          t("agent.cacheClearLogsDiskReleased", {
            size: formatBytes(residual.logBytes),
          })
        }}
      </template>
    </div>
  </div>

  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="confirmVisible" class="modal-overlay" @click.self="closeConfirm">
        <div class="modal confirm-modal" @click.stop>
          <h2>{{ t("agent.cacheClearLogsConfirmTitle") }}</h2>
          <p class="confirm-message">
            {{ t("agent.cacheClearLogsConfirmMessage") }}
          </p>
          <p v-if="summary" class="confirm-message confirm-message-detail">
            {{
              t("agent.cacheClearLogsSummary", {
                size: formatBytes(summary.logBytes),
                modelLogs: formatCount(summary.modelLogRows),
                events: formatCount(summary.events),
              })
            }}
          </p>
          <p v-if="summary" class="confirm-message confirm-message-detail">
            {{
              t("agent.cacheClearLogsKept", {
                sessions: formatCount(summary.sessions),
                childSessions: formatCount(summary.childSessions),
                archived: formatCount(
                  summary.archivedSessions + summary.archivedChildSessions,
                ),
              })
            }}
          </p>
          <div class="modal-actions">
            <button type="button" @click="closeConfirm">
              {{ t("common.cancel") }}
            </button>
            <button type="button" class="btn-danger" @click="confirmClear">
              {{ t("common.delete") }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cache-panel {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.cache-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg-deep) 68%, transparent);
  box-shadow: var(--shadow-inset-sm);
}

.cache-card-main {
  min-width: 0;
}

.cache-card h4 {
  margin: 0;
  font-size: 15px;
  color: var(--text-heading);
}

.cache-card p {
  margin: 0.35rem 0 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-muted);
}

.cache-card-scope {
  margin: 0.6rem 0 0;
  padding-left: 1.1rem;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-secondary);
}

.cache-card-warning {
  color: var(--danger) !important;
}

.cache-card-size {
  font-size: 12.5px !important;
  color: var(--text-heading) !important;
}

.cache-card-kept {
  font-size: 12.5px !important;
  color: var(--text-secondary) !important;
}

.cache-card-hint {
  font-size: 12.5px !important;
  color: var(--text-muted) !important;
}

.confirm-message-detail {
  margin-top: -0.75rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.cache-clear-btn {
  flex-shrink: 0;
  font-size: 13px;
}

.cache-message {
  padding: 0.6rem 0.75rem;
  border-radius: var(--radius-sm);
  font-size: 13px;
  border: 1px solid transparent;
}

.cache-message-error {
  border-color: rgba(199, 91, 91, 0.25);
  background: var(--danger-light);
  color: var(--danger);
}

.cache-message-success {
  border-color: var(--success-border);
  background: var(--success-bg);
  color: var(--success-text);
  line-height: 1.6;
}

/* 确认弹窗通过 Teleport 挂到 body，样式需在本组件内自带（与其它确认弹窗保持一致）。 */
.btn-danger {
  background: linear-gradient(145deg, #d46a6a 0%, #c75b5b 55%, #b04a4a 100%);
  color: #fff;
  border: none;
  box-shadow:
    4px 4px 14px rgba(176, 74, 74, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
}

.btn-danger:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-1px);
  box-shadow:
    6px 6px 18px rgba(176, 74, 74, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.4);
}

.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}

.modal {
  width: min(480px, 90vw);
  padding: 1.5rem;
  background: var(--surface);
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-float);
}

.confirm-modal h2 {
  margin: 0 0 0.75rem;
  font-size: var(--text-2xl);
  letter-spacing: -0.02em;
  color: var(--text-heading);
}

.confirm-message {
  margin: 0 0 1.25rem;
  font-size: var(--text-base);
  line-height: 1.6;
  color: var(--text-secondary);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.22s var(--ease-out);
}

.modal-fade-enter-active .modal,
.modal-fade-leave-active .modal {
  transition:
    opacity 0.22s var(--ease-out),
    transform 0.22s var(--ease-spring);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.modal-fade-enter-from .modal,
.modal-fade-leave-to .modal {
  opacity: 0;
  transform: translateY(12px) scale(0.96);
}
</style>

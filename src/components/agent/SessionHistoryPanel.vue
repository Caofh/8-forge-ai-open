<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import type {
  AgentSession,
  AgentSessionMeta,
  ChatMessage,
  WorkspaceProject,
} from "@shared/agents/types";
import { useLocale } from "@/i18n/composables/useLocale";
import { translateRole, translateSessionTitle } from "@/i18n/utils/translate";
import MessageContent from "./MessageContent.vue";

type ProjectSessionGroup = {
  project: WorkspaceProject;
  sessions: AgentSessionMeta[];
};

const emit = defineEmits<{
  openSession: [sessionId: string];
}>();

const i18n = useI18n({ useScope: "global" });
const { t } = i18n;
const { formatDateTime } = useLocale();

const loading = ref(false);
const detailLoading = ref(false);
const error = ref("");
const groups = ref<ProjectSessionGroup[]>([]);
const selectedId = ref<string | null>(null);
const detailSession = ref<AgentSession | null>(null);
const collapsedMessageIds = ref<Record<string, boolean>>({});
const copiedMessageId = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const totalCount = computed(() =>
  groups.value.reduce((sum, group) => sum + group.sessions.length, 0),
);

const selectedMeta = computed(() => {
  if (!selectedId.value) return null;
  for (const group of groups.value) {
    const found = group.sessions.find((s) => s.id === selectedId.value);
    if (found) return found;
  }
  return null;
});

function formatCardTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hours}:${minutes}`;
}

function shortId(id: string) {
  return id.slice(0, 8);
}

function sessionTitle(title: string) {
  return translateSessionTitle(i18n, title);
}

async function loadGroups() {
  const workspace = await bridge.agent.getWorkspace();
  const lists = await Promise.all(
    workspace.projects.map(async (project) => ({
      project,
      sessions: await bridge.agent.listSessions(project.id),
    })),
  );
  groups.value = lists
    .filter((group) => group.sessions.length > 0)
    .sort((a, b) => a.project.name.localeCompare(b.project.name, "zh-CN"));
}

async function loadDetail(id: string) {
  detailLoading.value = true;
  collapsedMessageIds.value = {};
  try {
    detailSession.value = await bridge.agent.getSession(id);
  } finally {
    detailLoading.value = false;
  }
}

async function selectSession(meta: AgentSessionMeta) {
  if (selectedId.value === meta.id) return;
  selectedId.value = meta.id;
  await loadDetail(meta.id);
}

const MIN_REFRESH_LOADING_MS = 300;

async function refresh() {
  loading.value = true;
  error.value = "";
  const startedAt = Date.now();
  try {
    await loadGroups();
    if (!groups.value.length) {
      selectedId.value = null;
      detailSession.value = null;
      return;
    }
    const stillExists =
      selectedId.value &&
      groups.value.some((group) =>
        group.sessions.some((s) => s.id === selectedId.value),
      );
    if (!stillExists) {
      const first = groups.value[0]?.sessions[0];
      if (first) {
        selectedId.value = first.id;
        await loadDetail(first.id);
      }
    } else if (selectedId.value) {
      await loadDetail(selectedId.value);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    const remaining = MIN_REFRESH_LOADING_MS - (Date.now() - startedAt);
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
    loading.value = false;
  }
}

function openInChat() {
  if (!selectedId.value) return;
  emit("openSession", selectedId.value);
}

function isMessageCollapsed(id: string) {
  return collapsedMessageIds.value[id] === true;
}

function toggleMessageCollapsed(id: string) {
  collapsedMessageIds.value = {
    ...collapsedMessageIds.value,
    [id]: !collapsedMessageIds.value[id],
  };
}

function messageCopyText(message: ChatMessage) {
  return message.content || "";
}

/**
 * 归档会话详情里的干预留痕摘要。
 *
 * 归档会话只能「看」，不能回到会话里点开 tag（那需要恢复归档）。
 * 因此这里直接把结论摆成一行文字：补充了几次、是否被要求立即结束 ——
 * 归档记录本身的价值就是「事后回看这段工作怎么结束的」，
 * 如果不说清「不是自然跑完」，回看时会高估这条结论的完整度。
 */
function interventionSummary(message: ChatMessage) {
  const record = message.turnIntervention;
  if (!record) return "";
  const parts: string[] = [];
  if (record.supplements.length) {
    parts.push(t("agent.turnInterventionSupplementTag", { count: record.supplements.length }));
  }
  if (record.finishNow) parts.push(t("agent.turnInterventionFinishTag"));
  return parts.join(" · ");
}

/** 归档详情里展开的补充原文（按消息 id 记，默认收起）。 */
const expandedInterventionIds = ref<Record<string, boolean>>({});

function isInterventionExpanded(id: string) {
  return expandedInterventionIds.value[id] === true;
}

function toggleInterventionExpanded(id: string) {
  expandedInterventionIds.value = {
    ...expandedInterventionIds.value,
    [id]: !expandedInterventionIds.value[id],
  };
}

/** 一条补充的显示文本：只贴图没写字时给占位，避免出现空行。 */
function supplementText(item: { text: string; imageCount: number }) {
  const text = item.text.trim();
  if (text) return text;
  return item.imageCount > 0
    ? t("agent.turnInterventionImageOnly", { count: item.imageCount })
    : t("agent.turnInterventionEmptySupplement");
}

function writeClipboardFallback(text: string) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(textarea);
  if (!ok) throw new Error("复制失败");
}

async function writeClipboardText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    writeClipboardFallback(text);
  }
}

async function copyMessage(message: ChatMessage) {
  try {
    await writeClipboardText(messageCopyText(message));
    copiedMessageId.value = message.id;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      if (copiedMessageId.value === message.id) copiedMessageId.value = null;
    }, 1500);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(() => {
  void refresh();
});

onUnmounted(() => {
  clearTimeout(copiedTimer);
});

defineExpose({ refresh });
</script>

<template>
  <div class="session-history-panel">
    <div class="session-history-toolbar">
      <button
        type="button"
        class="session-history-refresh"
        :disabled="loading"
        @click="refresh"
      >
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          fill="none"
          :class="{ spinning: loading }"
        >
          <path
            d="M13.5 2.5v3h-3"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M12.73 5.48A5.5 5.5 0 1 0 8 13"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        {{ loading ? t("common.loading") : t("agent.modelLogsRefresh") }}
      </button>
    </div>

    <div v-if="error" class="modal-error">
      {{ t("common.error", { message: error }) }}
    </div>

    <div v-if="!loading && !groups.length" class="session-history-empty">
      {{ t("agent.sessionHistoryEmpty") }}
    </div>

    <div v-else class="session-history-body">
      <section class="session-history-list-pane">
        <header class="session-history-pane-header">
          <h3 class="session-history-pane-title">
            {{ t("agent.sessionHistoryListTitle") }}
          </h3>
          <span class="session-history-pane-badge">
            {{ t("agent.sessionHistoryCount", { count: totalCount }) }}
          </span>
        </header>
        <div class="session-history-list-scroll">
          <section
            v-for="group in groups"
            :key="group.project.id"
            class="session-history-project"
          >
            <header class="session-history-project-header">
              <div class="session-history-project-main">
                <h4 class="session-history-project-name">
                  {{ group.project.name }}
                </h4>
                <p class="session-history-project-path">
                  {{ group.project.rootPath }}
                </p>
              </div>
              <span class="session-history-project-count">
                {{
                  t("agent.sessionHistoryProjectCount", {
                    count: group.sessions.length,
                  })
                }}
              </span>
            </header>

            <div class="session-history-grid">
              <article
                v-for="session in group.sessions"
                :key="session.id"
                class="session-history-card"
                :class="{ active: selectedId === session.id }"
              >
                <button
                  type="button"
                  class="session-history-card-main"
                  @click="selectSession(session)"
                >
                  <span class="session-history-card-title">{{
                    sessionTitle(session.title)
                  }}</span>
                  <span class="session-history-card-id">{{
                    shortId(session.id)
                  }}</span>
                  <span class="session-history-card-meta">
                    {{ formatCardTime(session.updatedAt) }}
                    ·
                    {{ t("agent.messages", { count: session.messageCount }) }}
                  </span>
                </button>
                <button
                  type="button"
                  class="session-history-card-action"
                  @click.stop="
                    selectSession(session);
                    openInChat();
                  "
                >
                  {{ t("agent.sessionHistoryViewChat") }}
                </button>
              </article>
            </div>
          </section>
        </div>
      </section>

      <section class="session-history-detail-pane">
        <header class="session-history-pane-header">
          <h3 class="session-history-pane-title">
            {{ t("agent.sessionHistoryDetailTitle") }}
          </h3>
          <span
            v-if="selectedMeta"
            class="session-history-pane-badge session-history-pane-badge--detail"
          >
            {{ sessionTitle(selectedMeta.title) }}
          </span>
        </header>

        <div class="session-history-detail">
          <header
            v-if="selectedMeta && detailSession"
            class="session-history-detail-header"
          >
            <div>
              <h4 class="session-history-detail-title">
                {{ sessionTitle(selectedMeta.title) }}
              </h4>
              <p class="session-history-detail-meta">
                <span>{{ shortId(selectedMeta.id) }}</span>
                <span>{{ formatDateTime(selectedMeta.updatedAt) }}</span>
                <span>{{
                  t("agent.sessionHistoryRoundCount", {
                    count: detailSession.messages.length,
                  })
                }}</span>
              </p>
            </div>
            <button
              type="button"
              class="session-history-open-btn"
              @click="openInChat"
            >
              {{ t("agent.sessionHistoryViewChat") }}
            </button>
          </header>

          <div v-if="detailLoading" class="session-history-detail-loading">
            {{ t("common.loading") }}
          </div>

          <div v-else-if="detailSession" class="session-history-messages">
            <article
              v-for="msg in detailSession.messages"
              :key="msg.id"
              class="session-history-message"
              :class="[msg.role, { collapsed: isMessageCollapsed(msg.id) }]"
              role="button"
              tabindex="0"
              :aria-expanded="!isMessageCollapsed(msg.id)"
              @keydown.enter.prevent="toggleMessageCollapsed(msg.id)"
              @keydown.space.prevent="toggleMessageCollapsed(msg.id)"
            >
              <header
                class="session-history-message-head"
                @click="toggleMessageCollapsed(msg.id)"
              >
                <span class="session-history-message-toggle">
                  <span class="session-history-message-role">
                    {{ translateRole(i18n, msg.role) }}
                  </span>
                  <svg
                    class="session-history-message-chevron"
                    :class="{ collapsed: isMessageCollapsed(msg.id) }"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
                  </svg>
                </span>
                <span class="session-history-message-actions">
                  <button
                    type="button"
                    class="session-history-message-copy"
                    :disabled="!messageCopyText(msg)"
                    @click.stop="copyMessage(msg)"
                  >
                    {{ copiedMessageId === msg.id ? t("agent.modelLogsCopied") : t("agent.copyMessage") }}
                  </button>
                  <time class="session-history-message-time">
                    {{ formatDateTime(msg.createdAt) }}
                  </time>
                </span>
              </header>
              <div
                v-show="!isMessageCollapsed(msg.id)"
                class="session-history-message-body"
                @click.stop
                @keydown.stop
              >
                <MessageContent
                  v-if="msg.content"
                  class="session-history-message-content"
                  :content="msg.content"
                />
                <p v-else class="session-history-message-empty">
                  {{ t("agent.sessionHistoryNoContent") }}
                </p>
                <!--
                  干预留痕：这条回答不是自然跑完的（补充过 / 被要求立即结束）。
                  归档会话不能跳回原会话，所以这里直接把摘要摊开，
                  点一下可展开每次补充的原文。
                -->
                <div v-if="interventionSummary(msg)" class="session-history-intervention">
                  <button
                    v-if="msg.turnIntervention?.supplements.length"
                    type="button"
                    class="session-history-intervention-tag is-clickable"
                    :aria-expanded="isInterventionExpanded(msg.id)"
                    @click.stop="toggleInterventionExpanded(msg.id)"
                  >
                    {{ interventionSummary(msg) }}
                    <span class="session-history-intervention-chevron" aria-hidden="true">
                      {{ isInterventionExpanded(msg.id) ? "▾" : "▸" }}
                    </span>
                  </button>
                  <span v-else class="session-history-intervention-tag">
                    {{ interventionSummary(msg) }}
                  </span>
                  <ol
                    v-if="msg.turnIntervention?.supplements.length && isInterventionExpanded(msg.id)"
                    class="session-history-intervention-list"
                  >
                    <li
                      v-for="(item, itemIndex) in msg.turnIntervention.supplements"
                      :key="`${msg.id}-supplement-${itemIndex}`"
                      class="session-history-intervention-item"
                    >
                      <span class="session-history-intervention-index">{{ itemIndex + 1 }}</span>
                      <span class="session-history-intervention-text">{{ supplementText(item) }}</span>
                      <time class="session-history-intervention-time">{{ formatDateTime(item.createdAt) }}</time>
                    </li>
                  </ol>
                </div>
              </div>
            </article>
          </div>

          <div v-else class="session-history-detail-empty">
            {{ t("agent.sessionHistorySelectHint") }}
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.session-history-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  flex: 1;
  overflow: hidden;
}

.session-history-toolbar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-shrink: 0;
  margin-bottom: 0.45rem;
}

.session-history-refresh {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  flex-shrink: 0;
  padding: 0.35rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
  box-shadow: none;
}

.session-history-refresh svg {
  width: 0.85rem;
  height: 0.85rem;
}

.session-history-refresh svg.spinning {
  animation: session-history-spin 0.75s linear infinite;
}

@keyframes session-history-spin {
  to {
    transform: rotate(360deg);
  }
}

.session-history-refresh:hover:not(:disabled) {
  color: var(--text);
  background: rgba(255, 255, 255, 0.92);
  transform: none;
}

.session-history-empty {
  padding: 2rem 1rem;
  text-align: center;
  color: var(--text-muted);
  font-size: var(--text-sm);
  border: 1px dashed rgba(184, 149, 106, 0.28);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.35);
}

.session-history-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 0.85rem;
  overflow: hidden;
}

.session-history-list-pane,
.session-history-detail-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
}

.session-history-list-pane {
  flex: 0 1 42%;
  min-height: 7.5rem;
  background: linear-gradient(180deg, #faf8f5 0%, #f5f2ec 100%);
}

.session-history-detail-pane {
  flex: 1 1 58%;
  min-height: 9rem;
  background: #fff;
}

.session-history-pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-shrink: 0;
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.18);
  background: rgba(255, 255, 255, 0.55);
}

.session-history-detail-pane .session-history-pane-header {
  background: #f8fafc;
  border-bottom-color: #e2e8f0;
}

.session-history-pane-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
}

.session-history-pane-badge {
  flex-shrink: 1;
  min-width: 0;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: #64748b;
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
}

.session-history-pane-badge--detail {
  max-width: 62%;
  color: var(--primary);
  background: rgba(184, 149, 106, 0.12);
}

.session-history-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0.65rem 0.75rem 0.75rem;
}

.session-history-project + .session-history-project {
  margin-top: 0.85rem;
}

.session-history-project-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.45rem;
}

.session-history-project-name {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text);
}

.session-history-project-path {
  margin: 0.15rem 0 0;
  font-size: var(--text-xs);
  color: #94a3b8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-history-project-count {
  flex-shrink: 0;
  font-size: var(--text-xs);
  color: #64748b;
  padding: 0.15rem 0.45rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
}

.session-history-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 0.45rem;
}

.session-history-card {
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 10px;
  background: #fff;
  overflow: hidden;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

.session-history-card.active {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: 0 0 0 1px rgba(184, 149, 106, 0.18);
}

.session-history-card-main {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.2rem;
  width: 100%;
  padding: 0.55rem 0.6rem 0.45rem;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}

.session-history-card-main:hover {
  background: #f8fafc;
  transform: none;
}

.session-history-card-title {
  width: 100%;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-history-card-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: var(--text-xs);
  color: #64748b;
}

.session-history-card-meta {
  font-size: var(--text-xs);
  color: #94a3b8;
}

.session-history-card-action {
  width: 100%;
  padding: 0.35rem 0.6rem;
  border: none;
  border-top: 1px solid #e2e8f0;
  background: #f8fafc;
  color: #475569;
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  box-shadow: none;
}

.session-history-card-action:hover {
  background: #eef2f7;
  color: #1e293b;
  transform: none;
}

.session-history-detail {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
  overflow: hidden;
}

.session-history-detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  flex-shrink: 0;
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid #eef2f7;
  background: #fcfdfe;
}

.session-history-detail-title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text);
}

.session-history-detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem 0.75rem;
  margin: 0.2rem 0 0;
  font-size: var(--text-xs);
  color: #64748b;
}

.session-history-open-btn {
  flex-shrink: 0;
  padding: 0.3rem 0.65rem;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #fff;
  color: #475569;
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  box-shadow: none;
}

.session-history-open-btn:hover {
  background: #fff;
  border-color: #94a3b8;
  color: #1e293b;
  transform: none;
}

.session-history-detail-loading,
.session-history-detail-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.session-history-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0.65rem 0.75rem;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.session-history-message {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 0.55rem 0.65rem;
  background: #fff;
}

.session-history-message:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.34);
  outline-offset: 2px;
}

.session-history-message.collapsed {
  background: #fcfdfe;
}

.session-history-message.user {
  border-left: 3px solid rgba(184, 149, 106, 0.55);
}

.session-history-message.assistant {
  border-left: 3px solid rgba(100, 116, 139, 0.45);
}

.session-history-message-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
  cursor: pointer;
}

.session-history-message.collapsed .session-history-message-head {
  margin-bottom: 0;
}

.session-history-message-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  min-width: 0;
  padding: 0;
  color: #475569;
}

.session-history-message:hover .session-history-message-toggle {
  color: #1e293b;
}

.session-history-message-role {
  font-size: var(--text-xs);
  font-weight: 600;
  color: currentColor;
}

.session-history-message-chevron {
  width: 0.8rem;
  height: 0.8rem;
  color: #94a3b8;
  transition: transform 0.16s ease;
}

.session-history-message-chevron.collapsed {
  transform: rotate(-90deg);
}

.session-history-message-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  flex-shrink: 0;
}

.session-history-message-copy {
  padding: 0.12rem 0.42rem;
  border: 1px solid rgba(148, 163, 184, 0.32);
  border-radius: 6px;
  background: rgba(248, 250, 252, 0.84);
  color: #64748b;
  font-size: var(--text-xs);
  font-weight: 600;
  cursor: pointer;
  box-shadow: none;
}

.session-history-message-copy:hover:not(:disabled) {
  background: #fff;
  border-color: rgba(148, 163, 184, 0.58);
  color: #1e293b;
  transform: none;
}

.session-history-message-copy:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.session-history-message-time {
  font-size: var(--text-xs);
  color: #94a3b8;
}

.session-history-message-content {
  margin: 0;
  font-size: var(--text-sm);
}

.session-history-message-content :deep(.markdown-body),
.session-history-message-content:deep(.markdown-body) {
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.58;
  user-select: text;
  cursor: text;
}

.session-history-message-content :deep(a) {
  cursor: pointer;
}

.session-history-message-body {
  user-select: text;
}

.session-history-message-empty {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-faint);
  font-style: italic;
}

/* ---------------------------------------------------- 干预留痕（归档详情） */

/*
 * 与 AgentPanel 消息列表里的 tag 同一套暖色：同一个概念在两处必须长得一样，
 * 否则用户会以为是两种不同的标记。
 */
.session-history-intervention {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin-top: 0.55rem;
}

.session-history-intervention-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  align-self: flex-start;
  padding: 0.14rem 0.48rem;
  border-radius: 999px;
  border: 1px solid rgba(184, 149, 106, 0.38);
  background: #fdf7ee;
  color: #8a6a3c;
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}

.session-history-intervention-tag.is-clickable {
  cursor: pointer;
  box-shadow: none;
}

.session-history-intervention-tag.is-clickable:hover {
  background: #fbf0e0;
}

.session-history-intervention-chevron {
  font-size: 9px;
  opacity: 0.7;
}

.session-history-intervention-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0;
  padding: 0.5rem 0.65rem;
  list-style: none;
  border-radius: var(--radius-sm);
  border-left: 2px solid rgba(184, 149, 106, 0.5);
  background: rgba(184, 149, 106, 0.06);
}

.session-history-intervention-item {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-reading);
}

.session-history-intervention-index {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.05rem;
  height: 1.05rem;
  border-radius: 50%;
  background: rgba(184, 149, 106, 0.18);
  color: #8a6a3c;
  font-family: var(--font-ui);
  font-size: 10px;
  font-weight: 700;
}

.session-history-intervention-text {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.session-history-intervention-time {
  flex-shrink: 0;
  font-family: var(--font-ui);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-faint);
}
</style>

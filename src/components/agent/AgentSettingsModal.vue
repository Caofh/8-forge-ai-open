<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { isIpcAvailable } from "@/bridge/client";
import { useToast } from "@/composables/useToast";
import type {
  AgentConfig,
  AgentProtocol,
  CoreAgentMode,
  ModelReasoningEffort,
  ModelProfile,
} from "@shared/agents/types";
import type { AppUpdateCheckResult } from "@shared/bridge/ipc";
import {
  CORE_AGENT_MODES,
  DEFAULT_CORE_AGENT,
  DEFAULT_MODEL_CONTEXT_LENGTH,
  createModelProfile,
  modelDisplayName,
  normalizeCoreAgent,
} from "@shared/agents/types";
import ModelLogSqlitePanel from "@/components/agent/ModelLogSqlitePanel.vue";
import ModelUsageSqlitePanel from "@/components/agent/ModelUsageSqlitePanel.vue";
import SessionHistoryPanel from "@/components/agent/SessionHistoryPanel.vue";
import ScheduledTasksPanel from "@/components/agent/ScheduledTasksPanel.vue";
import GlobalSkillsPanel from "@/components/agent/GlobalSkillsPanel.vue";
import McpServicesPanel from "@/components/agent/McpServicesPanel.vue";
import CodeReviewRulesPanel from "@/components/agent/CodeReviewRulesPanel.vue";
import DataRecordsPanel from "@/components/agent/DataRecordsPanel.vue";
import CacheClearPanel from "@/components/agent/CacheClearPanel.vue";
import type { CacheClearLogsResult } from "@shared/agents/cache-clear";

const show = defineModel<boolean>("show", { required: true });
type SettingsSection =
  | "general"
  | "models"
  | "modelUsageSqlite"
  | "modelLogsSqlite"
  | "sessions"
  | "scheduledTasks"
  | "skills"
  | "mcpServices"
  | "globalPrompt"
  | "codeReviewRules"
  | "dataRecords"
  | "cacheClear";

const settingsSection = defineModel<SettingsSection>("settingsSection", {
  required: true,
});
const editingModelId = defineModel<string>("editingModelId", {
  required: true,
});

const props = defineProps<{
  settingsDraft: AgentConfig;
  settingsError: string;
  settingsSuccess: string;
  savingConfig: boolean;
  currentConversationBusy?: boolean;
}>();

const emit = defineEmits<{
  save: [];
  "open-session": [sessionId: string];
  /** 「清除缓存」完成后通知父级刷新会话 / 日志相关内存态 */
  "cache-cleared": [result: CacheClearLogsResult];
}>();

const { t } = useI18n({ useScope: "global" });
const toast = useToast();
const modelLogSqlitePanelRef = ref<InstanceType<typeof ModelLogSqlitePanel> | null>(null);
const modelUsageSqlitePanelRef = ref<InstanceType<typeof ModelUsageSqlitePanel> | null>(null);
const sessionHistoryPanelRef = ref<InstanceType<
  typeof SessionHistoryPanel
> | null>(null);
const scheduledTasksPanelRef = ref<InstanceType<
  typeof ScheduledTasksPanel
> | null>(null);
const globalSkillsPanelRef = ref<InstanceType<typeof GlobalSkillsPanel> | null>(
  null,
);
const mcpServicesPanelRef = ref<InstanceType<typeof McpServicesPanel> | null>(
  null,
);

const BAIDU_COOKIE_GUIDE_SRC = new URL(
  "help/baidu-cookie-guide.png",
  window.location.href,
).toString();
const COOKIE_GUIDE_IMAGE_WIDTH = 1024;
const COOKIE_GUIDE_IMAGE_HEIGHT = 557;
const COOKIE_GUIDE_POPOVER_WIDTH = 480;
const cookieGuideVisible = ref(false);
const cookieGuidePos = ref({
  x: 0,
  y: 0,
  arrowX: 0,
  placement: "above" as "above" | "below",
});
const cookieGuidePopoverRef = ref<HTMLElement | null>(null);
let cookieGuideHideTimer: ReturnType<typeof setTimeout> | null = null;
let cookieGuideAnchor: HTMLElement | null = null;
const currentVersion = ref("");
const updateChecking = ref(false);
const updateCheckResult = ref<AppUpdateCheckResult | null>(null);
const updateDialogVisible = ref(false);
const updateInstalling = ref(false);
const updateProgress = ref(0);
const updateMessage = ref("");
const updateError = ref("");
const updateSuccess = ref("");
const updateRestartCountdown = ref(0);
let updateRestartTimer: ReturnType<typeof setInterval> | null = null;
const isElectronRuntime =
  /Electron/i.test(navigator.userAgent) && isIpcAvailable();
const unsubscribeUpdateInstallProgress = isElectronRuntime
  ? bridge.app.onUpdateInstallProgress((progress) => {
      if (progress.message) updateMessage.value = progress.message;
      if (progress.percent !== undefined) {
        updateProgress.value = Math.max(updateProgress.value, progress.percent);
      }
    })
  : null;

function clearCookieGuideHideTimer() {
  if (cookieGuideHideTimer) {
    clearTimeout(cookieGuideHideTimer);
    cookieGuideHideTimer = null;
  }
}

function estimateCookieGuideHeight(popoverWidth: number) {
  const headerHeight = 38;
  const bodyPadding = 18;
  const innerWidth = popoverWidth - bodyPadding;
  const maxImgHeight = Math.min(340, window.innerHeight * 0.46);
  let imgHeight =
    innerWidth * (COOKIE_GUIDE_IMAGE_HEIGHT / COOKIE_GUIDE_IMAGE_WIDTH);
  if (imgHeight > maxImgHeight) imgHeight = maxImgHeight;
  return Math.round(headerHeight + bodyPadding + imgHeight);
}

function positionCookieGuide(target: HTMLElement) {
  const anchor =
    target.closest(".web-search-cookie-howto") ??
    target.closest(".web-search-cookie-hint") ??
    target;
  const rect = anchor.getBoundingClientRect();
  const popoverWidth = Math.min(
    COOKIE_GUIDE_POPOVER_WIDTH,
    window.innerWidth - 32,
  );
  const gap = 10;
  const margin = 16;
  const shiftRight = -16;
  const popoverHeight = estimateCookieGuideHeight(popoverWidth);

  let x = rect.left + rect.width / 2 - popoverWidth / 2 + shiftRight;
  x = Math.min(Math.max(x, margin), window.innerWidth - margin - popoverWidth);

  let placement: "above" | "below" = "above";
  let y = rect.top - popoverHeight - gap;
  if (y < margin) {
    placement = "below";
    y = rect.bottom + gap;
  }
  if (y + popoverHeight > window.innerHeight - margin) {
    y = window.innerHeight - margin - popoverHeight;
  }

  const anchorCenterX = rect.left + rect.width / 2;
  const arrowX = Math.min(Math.max(anchorCenterX - x, 28), popoverWidth - 28);

  cookieGuidePos.value = {
    x: Math.round(x),
    y: Math.round(y),
    arrowX: Math.round(arrowX),
    placement,
  };
}

async function showCookieGuide(event: Event) {
  clearCookieGuideHideTimer();
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  cookieGuideAnchor = target;
  cookieGuideVisible.value = true;
  await nextTick();
  positionCookieGuide(target);
}

function scheduleHideCookieGuide() {
  clearCookieGuideHideTimer();
  cookieGuideHideTimer = setTimeout(() => {
    cookieGuideVisible.value = false;
    cookieGuideAnchor = null;
  }, 120);
}

onBeforeUnmount(() => {
  clearCookieGuideHideTimer();
  clearUpdateRestartTimer();
  unsubscribeUpdateInstallProgress?.();
});

const disabledWhileBusyTitle = computed(() =>
  props.currentConversationBusy ? "模型进行中，此功能不可用" : "",
);

function isSectionDisabledWhileBusy(sectionId: SettingsSection) {
  return Boolean(
    props.currentConversationBusy &&
    sectionId !== "models" &&
    sectionId !== "modelUsageSqlite" &&
    sectionId !== "modelLogsSqlite" &&
    // 「重要数据」写的是独立的库表（agents/sql-DB/data-records.sqlite），不参与本轮对话的配置，
    // 回合进行中也允许打开 / 编辑 —— 模型正需要某条数据时，用户得能马上补上。
    sectionId !== "dataRecords",
  );
}

const SETTINGS_SECTIONS = [
  { id: "models" as const, labelKey: "agent.settingsSectionModels" },
  { id: "modelUsageSqlite" as const, labelKey: "agent.settingsSectionModelUsageSqlite" },
  { id: "modelLogsSqlite" as const, labelKey: "agent.settingsSectionModelLogsSqlite" },
  { id: "sessions" as const, labelKey: "agent.settingsSectionSessions" },
  { id: "scheduledTasks" as const, labelKey: "agent.settingsSectionScheduledTasks" },
  { id: "skills" as const, labelKey: "agent.settingsSectionSkills" },
  { id: "mcpServices" as const, labelKey: "agent.settingsSectionMcpServices" },
  { id: "globalPrompt" as const, labelKey: "agent.settingsSectionGlobalPrompt" },
  { id: "codeReviewRules" as const, labelKey: "agent.settingsSectionCodeReviewRules" },
  { id: "dataRecords" as const, labelKey: "agent.settingsSectionDataRecords" },
  { id: "general" as const, labelKey: "agent.settingsSectionGeneral" },
  { id: "cacheClear" as const, labelKey: "agent.settingsSectionCacheClear" },
];

const protocols: {
  value: AgentProtocol;
  labelKey: "agent.protocolOpenai" | "agent.protocolAnthropic";
}[] = [
  { value: "openai", labelKey: "agent.protocolOpenai" },
  { value: "anthropic", labelKey: "agent.protocolAnthropic" },
];

const reasoningOptions: {
  value: ModelReasoningEffort;
  labelKey:
    | "agent.reasoningOff"
    | "agent.reasoningMinimal"
    | "agent.reasoningLight"
    | "agent.reasoningMedium"
    | "agent.reasoningHigh"
    | "agent.reasoningExtraHigh"
    | "agent.reasoningMax";
}[] = [
  { value: "off", labelKey: "agent.reasoningOff" },
  { value: "minimal", labelKey: "agent.reasoningMinimal" },
  { value: "low", labelKey: "agent.reasoningLight" },
  { value: "medium", labelKey: "agent.reasoningMedium" },
  { value: "high", labelKey: "agent.reasoningHigh" },
  { value: "xhigh", labelKey: "agent.reasoningExtraHigh" },
  { value: "max", labelKey: "agent.reasoningMax" },
];

const editingModel = computed(
  () =>
    props.settingsDraft.models.find((m) => m.id === editingModelId.value) ??
    null,
);

/** API Key 是否以明文展示（默认密文） */
const apiKeyVisible = ref(false);

const settingsCoreAgent = computed<CoreAgentMode>(() =>
  normalizeCoreAgent(props.settingsDraft.coreAgent) ?? DEFAULT_CORE_AGENT,
);

function setSettingsCoreAgent(mode: CoreAgentMode) {
  props.settingsDraft.coreAgent = mode;
}

/**
 * 「追问建议」开关的当前值。
 *
 * 缺省按**开启**处理，与主进程 `config.followUpSuggestions === false` 的判定严格对齐：
 * 只要两边对「没写过这个字段」的解读不一致，就会出现「设置里显示开着、实际不生成」的错位。
 */
const followUpSuggestionsEnabled = computed(
  () => props.settingsDraft.followUpSuggestions !== false,
);

function setFollowUpSuggestionsEnabled(enabled: boolean) {
  props.settingsDraft.followUpSuggestions = enabled;
}

function labelModel(model: ModelProfile) {
  return modelDisplayName(model);
}

function isDefaultModel(modelId: string) {
  return props.settingsDraft.activeModelId === modelId;
}

function setDefaultModel(modelId: string) {
  props.settingsDraft.activeModelId = modelId;
}

function addModel() {
  const model = createModelProfile({ name: t("agent.newModel") });
  props.settingsDraft.models.push(model);
  editingModelId.value = model.id;
}

function normalizeContextLength(model: ModelProfile) {
  if (!model.contextLength || model.contextLength <= 0) {
    model.contextLength = DEFAULT_MODEL_CONTEXT_LENGTH;
    return;
  }
  model.contextLength = Math.round(model.contextLength);
}

function deleteModel(modelId: string) {
  if (props.settingsDraft.models.length <= 1) return;
  const index = props.settingsDraft.models.findIndex((m) => m.id === modelId);
  if (index === -1) return;
  props.settingsDraft.models.splice(index, 1);
  if (props.settingsDraft.activeModelId === modelId) {
    props.settingsDraft.activeModelId = props.settingsDraft.models[0]?.id ?? "";
  }
  if (editingModelId.value === modelId) {
    editingModelId.value = props.settingsDraft.models[0]?.id ?? "";
  }
}

function messageFromError(error: unknown) {
  if (error instanceof Error) return error.message;
  return String(error || "Unknown error");
}

function clearUpdateRestartTimer() {
  if (updateRestartTimer) {
    clearInterval(updateRestartTimer);
    updateRestartTimer = null;
  }
}

function startUpdateRestartCountdown() {
  clearUpdateRestartTimer();
  updateRestartCountdown.value = 8;
  updateRestartTimer = setInterval(() => {
    updateRestartCountdown.value -= 1;
    if (updateRestartCountdown.value <= 0) {
      clearUpdateRestartTimer();
      void bridge.app.restartApp();
    }
  }, 1000);
}

async function refreshCurrentVersion() {
  if (!isElectronRuntime) return;
  try {
    currentVersion.value = await bridge.app.getVersion();
  } catch {
    currentVersion.value = "";
  }
}

async function checkUpdate() {
  if (!isElectronRuntime) return;
  updateChecking.value = true;
  updateError.value = "";
  updateSuccess.value = "";
  // updateCheckResult.value = null;

  try {
    const result = await bridge.app.checkUpdate();
    updateCheckResult.value = result;
    currentVersion.value = result.currentVersion;
    if (result.hasUpdate) {
      updateMessage.value = "";
      updateProgress.value = 0;
      updateDialogVisible.value = true;
    } else {
      toast.show(
        t("agent.updateAlreadyLatest", {
          version: result.currentVersion,
        }),
        "success",
        3000,
      );
    }
  } catch (error) {
    toast.show(
      t("agent.updateCheckFailed", {
        message: messageFromError(error),
      }),
      "error",
      3000,
    );
  } finally {
    updateChecking.value = false;
  }
}

async function installUpdate() {
  if (!isElectronRuntime) return;
  if (updateInstalling.value) return;
  updateInstalling.value = true;
  updateError.value = "";
  updateSuccess.value = "";
  updateMessage.value = t("agent.updateInstalling");
  updateProgress.value = 1;

  try {
    await bridge.app.installUpdate();
    updateProgress.value = 100;
    updateMessage.value = t("agent.updateInstallFinished");
    updateSuccess.value = t("agent.updateInstallFinished");
    updateCheckResult.value = await bridge.app.checkUpdate();
    startUpdateRestartCountdown();
  } catch (error) {
    clearUpdateRestartTimer();
    updateRestartCountdown.value = 0;
    updateMessage.value = "";
    updateProgress.value = Math.min(updateProgress.value, 95);
    updateError.value = t("agent.updateInstallFailed", {
      message: messageFromError(error),
    });
  } finally {
    updateInstalling.value = false;
  }
}

watch(settingsSection, (section) => {
  if (isSectionDisabledWhileBusy(section)) return;
  if (section === "general" && !currentVersion.value) {
    void refreshCurrentVersion();
  }
  // if (section === "modelUsageSqlite") {
  //   nextTick(() => {
  //     modelUsageSqlitePanelRef.value?.refresh();
  //   });
  // }
  // if (section === "modelLogsSqlite") {
  //   nextTick(() => {
  //     modelLogSqlitePanelRef.value?.refresh();
  //   });
  // }
  // if (section === "sessions") {
  //   nextTick(() => {
  //     sessionHistoryPanelRef.value?.refresh();
  //   });
  // }
  // if (section === "scheduledTasks") {
  //   nextTick(() => {
  //     scheduledTasksPanelRef.value?.refresh();
  //   });
  // }
  // if (section === "skills") {
  //   nextTick(() => {
  //     globalSkillsPanelRef.value?.refresh();
  //   });
  // }
});

// 切换模型时回到密文状态，避免明文状态被带到其它模型
watch(editingModelId, () => {
  apiKeyVisible.value = false;
});

watch(settingsSection, (section) => {
  if (section !== "models") apiKeyVisible.value = false;
});

watch(show, (visible) => {
  if (visible) {
    void refreshCurrentVersion();
    return;
  }
  apiKeyVisible.value = false;
  updateDialogVisible.value = false;
  clearUpdateRestartTimer();
  updateInstalling.value = false;
  updateProgress.value = 0;
  updateMessage.value = "";
  updateRestartCountdown.value = 0;
});
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="show" class="modal-overlay">
      <div class="modal modal-settings" @click.stop>
        <div class="settings-shell">
          <aside class="settings-nav">
            <button
              type="button"
              class="settings-back btn-ghost"
              @click="show = false"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M10.5 3.5 6 8l4.5 4.5-.7.7L4.6 8l5.2-5.2.7.7z"
                />
              </svg>
              {{ t("common.back") }}
            </button>
            <nav class="settings-nav-list">
              <button
                v-for="section in SETTINGS_SECTIONS"
                :key="section.id"
                type="button"
                class="settings-nav-item"
                :class="{ active: settingsSection === section.id }"
                :disabled="isSectionDisabledWhileBusy(section.id)"
                :title="
                  isSectionDisabledWhileBusy(section.id)
                    ? disabledWhileBusyTitle
                    : t(section.labelKey)
                "
                @click="
                  !isSectionDisabledWhileBusy(section.id) &&
                  (settingsSection = section.id)
                "
              >
                <span class="settings-nav-icon" aria-hidden="true">
                  <svg v-if="section.id === 'general'" viewBox="0 0 16 16">
                    <path
                      fill="currentColor"
                      d="M8 1.75a6.25 6.25 0 1 1 0 12.5 6.25 6.25 0 0 1 0-12.5zm0 1.25a5 5 0 1 0 0 10A5 5 0 0 0 8 3zm-.75 4.25h1.5v4h-1.5v-4zM8 4.8a.85.85 0 1 1 0 1.7.85.85 0 0 1 0-1.7z"
                    />
                  </svg>
                  <svg v-else-if="section.id === 'models'" viewBox="0 0 16 16">
                    <path
                      fill="currentColor"
                      d="M5 3h6a1.5 1.5 0 0 1 1.5 1.5V5h1.5a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.5.5H12.5v2H14a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.5.5H12.5V13A1.5 1.5 0 0 1 11 14.5H5A1.5 1.5 0 0 1 3.5 13v-.5H2a.5.5 0 0 1-.5-.5v-2a.5.5 0 0 1 .5-.5h1.5V9H2a.5.5 0 0 1-.5-.5v-2A.5.5 0 0 1 2 6h1.5V4.5A1.5 1.5 0 0 1 5 3zm0 1.5v8h6v-8H5zm1.5 3h3v2h-3V7.5z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'modelUsageSqlite'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M3 3.5A1.5 1.5 0 0 1 4.5 2h7A1.5 1.5 0 0 1 13 3.5v9A1.5 1.5 0 0 1 11.5 14h-7A1.5 1.5 0 0 1 3 12.5v-9zm2 7.5h1.25V7.5H5V11zm2.35 0H8.6V5H7.35v6zm2.4 0H11V8.75H9.75V11z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'modelLogsSqlite'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M3 2.5h7l3 3V13.5A1.5 1.5 0 0 1 11.5 15h-8A1.5 1.5 0 0 1 2 13.5V4A1.5 1.5 0 0 1 3.5 2.5H3zm7 .5V6h2.5L10 3zm-6 2h5v1H4V5zm0 2.5h8V9H4V7.5zm0 2.5h8v1H4v-1z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'sessions'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M2.5 3.5A1.5 1.5 0 0 1 4 2h5.2l1.3 1.5H12A1.5 1.5 0 0 1 13.5 5v7A1.5 1.5 0 0 1 12 13.5H4A1.5 1.5 0 0 1 2.5 12V3.5zM4 3.5v8.5h8V5.9L10.6 4.5H4z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'scheduledTasks'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M8 1.75A6.25 6.25 0 1 1 8 14.25 6.25 6.25 0 0 1 8 1.75Zm0 1.25a5 5 0 1 0 0 10A5 5 0 0 0 8 3Zm.5 2v3.08l2.15 1.28-.64 1.08-2.76-1.64V5h1.25Z"
                    />
                  </svg>
                  <svg v-else-if="section.id === 'skills'" viewBox="0 0 16 16">
                    <path
                      fill="currentColor"
                      d="M2 3.5h12v1H2v-1zm0 3h12v1H2v-1zm0 3h8v1H2v-1zm10.5 1.5 1.5 1.5-1.5 1.5-.7-.7.8-.8-.8-.8.7-.7z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'mcpServices'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M5.5 2h1v3h3V2h1v3H12v1.2a3.7 3.7 0 0 1-3.2 3.66V12h2.45v1H4.75v-1H7.8V9.86A3.7 3.7 0 0 1 4 6.2V5h1.5V2Zm-.48 4A2.7 2.7 0 0 0 7.7 8.9h.6A2.7 2.7 0 0 0 10.98 6H5.02Z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'codeReviewRules'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M3 2.5h10A1.5 1.5 0 0 1 14.5 4v8A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5Zm0 1.25a.25.25 0 0 0-.25.25v8c0 .14.11.25.25.25h10a.25.25 0 0 0 .25-.25V4a.25.25 0 0 0-.25-.25H3ZM4 5h8v1H4V5Zm0 2.5h5v1H4v-1Zm0 2.5h3v1H4v-1Z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'globalPrompt'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M3 2.5A1.5 1.5 0 0 1 4.5 1h7A1.5 1.5 0 0 1 13 2.5v11A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-11Zm1.5-.25a.25.25 0 0 0-.25.25v11c0 .14.11.25.25.25h7c.14 0 .25-.11.25-.25v-11a.25.25 0 0 0-.25-.25h-7ZM5.5 4h5v1h-5V4Zm0 2.5h5v1h-5v-1Zm0 2.5h3.4v1H5.5V9Z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'dataRecords'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M8 1.5c3.04 0 5.5 1.05 5.5 2.35v8.3c0 1.3-2.46 2.35-5.5 2.35S2.5 13.45 2.5 12.15v-8.3C2.5 2.55 4.96 1.5 8 1.5Zm0 1.2c-2.55 0-4.3.78-4.3 1.15s1.75 1.15 4.3 1.15 4.3-.78 4.3-1.15S10.55 2.7 8 2.7Zm4.3 3.1c-.9.55-2.5.9-4.3.9s-3.4-.35-4.3-.9v2.4c0 .37 1.75 1.15 4.3 1.15s4.3-.78 4.3-1.15V5.8Zm0 3.9c-.9.55-2.5.9-4.3.9s-3.4-.35-4.3-.9v2.45c0 .37 1.75 1.15 4.3 1.15s4.3-.78 4.3-1.15V9.7Z"
                    />
                  </svg>
                  <svg
                    v-else-if="section.id === 'cacheClear'"
                    viewBox="0 0 16 16"
                  >
                    <path
                      fill="currentColor"
                      d="M6.25 1.5h3.5a1 1 0 0 1 1 1V3.5h2.5a.6.6 0 1 1 0 1.2h-.55l-.62 8.06A1.75 1.75 0 0 1 10.34 14.5H5.66a1.75 1.75 0 0 1-1.74-1.74L3.3 4.7H2.75a.6.6 0 0 1 0-1.2h2.5V2.5a1 1 0 0 1 1-1Zm.25 2h3V2.75h-3V3.5Zm-.9 1.2.56 7.86c.02.35.31.62.66.62h4.36c.35 0 .64-.27.66-.62l.56-7.86H5.6Zm1.55 1.4h1v5.4h-1V7.1Zm2.2 0h1v5.4h-1V7.1Z"
                    />
                  </svg>
                </span>
                <span class="settings-nav-label">{{
                  t(section.labelKey)
                }}</span>
              </button>
            </nav>
            <p class="settings-nav-footnote">
              {{ t("agent.settingsSavedLocally") }}
            </p>
          </aside>

          <div
            class="settings-main"
            :class="{
              'settings-main--usage': settingsSection === 'modelUsageSqlite',
              'settings-main--logs': settingsSection === 'modelLogsSqlite',
              'settings-main--sessions': settingsSection === 'sessions',
              'settings-main--scheduled-tasks': settingsSection === 'scheduledTasks',
              'settings-main--skills': settingsSection === 'skills',
              'settings-main--mcp': settingsSection === 'mcpServices',
              'settings-main--global-prompt': settingsSection === 'globalPrompt',
              'settings-main--code-review-rules': settingsSection === 'codeReviewRules',
              'settings-main--data-records': settingsSection === 'dataRecords',
              'settings-main--cache-clear': settingsSection === 'cacheClear',
            }"
          >
            <header class="settings-main-header">
              <div>
                <h2>{{ t("agent.settingsTitle") }}</h2>
                <p
                  v-if="settingsSection === 'general'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionGeneralDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'models'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionModelsDesc") }}
                  <a
                    class="settings-main-help-link"
                    href="https://ollama.com/download"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {{ t("agent.localOllamaTutorial") }}
                  </a>
                </p>
                <p
                  v-else-if="settingsSection === 'modelUsageSqlite'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionModelUsageSqliteDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'modelLogsSqlite'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionModelLogsSqliteDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'sessions'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionSessionsDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'scheduledTasks'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionScheduledTasksDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'skills'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionSkillsDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'mcpServices'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionMcpServicesDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'globalPrompt'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionGlobalPromptDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'codeReviewRules'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionCodeReviewRulesDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'dataRecords'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionDataRecordsDesc") }}
                </p>
                <p
                  v-else-if="settingsSection === 'cacheClear'"
                  class="settings-main-desc"
                >
                  {{ t("agent.settingsSectionCacheClearDesc") }}
                </p>
              </div>
            </header>

            <div v-if="settingsError" class="modal-error">
              {{ t("common.error", { message: settingsError }) }}
            </div>
            <div v-if="settingsSuccess" class="modal-success">
              {{ settingsSuccess }}
            </div>

            <div
              v-if="settingsSection === 'general'"
              class="settings-panel settings-panel-general"
            >
              <h3 class="settings-panel-title">
                {{ t("agent.settingsSectionGeneral") }}
              </h3>
              <section class="general-card">
                <div class="general-card-main">
                  <h4>{{ t("agent.updateCheckTitle") }}</h4>
                  <p>{{ t("agent.updateCheckDesc") }}</p>
                  <div class="version-row">
                    <span>{{ t("agent.currentVersion") }}</span>
                    <strong>{{ currentVersion || "--" }}</strong>
                  </div>
                  <div v-if="updateCheckResult" class="version-row">
                    <span>{{ t("agent.latestVersion") }}</span>
                    <strong>{{ updateCheckResult?.latestVersion || '--' }}</strong>
                  </div>
                </div>
                <button
                  type="button"
                  class="btn-primary"
                  :disabled="updateChecking || updateInstalling"
                  @click="checkUpdate"
                >
                  {{
                    updateChecking
                      ? t("agent.updateChecking")
                      : t("agent.checkUpdate")
                  }}
                </button>
              </section>

              <section class="general-card agent-mode-card">
                <div class="agent-mode-main">
                  <h4>{{ t("agent.coreAgentSectionTitle") }}</h4>
                  <p>{{ t("agent.coreAgentSectionDesc") }}</p>
                  <div class="agent-mode-list">
                    <label
                      v-for="mode in CORE_AGENT_MODES"
                      :key="mode.id"
                      class="agent-mode-item"
                      :class="{ selected: settingsCoreAgent === mode.id }"
                    >
                      <input
                        type="radio"
                        name="settings-core-agent"
                        :value="mode.id"
                        :checked="settingsCoreAgent === mode.id"
                        @change="setSettingsCoreAgent(mode.id)"
                      />
                      <span class="agent-mode-item-body">
                        <span class="agent-mode-item-title">{{ mode.label }}</span>
                        <span class="agent-mode-item-desc">{{ mode.description }}</span>
                      </span>
                    </label>
                  </div>
                  <p class="agent-mode-hint">{{ t("agent.coreAgentGlobalHint") }}</p>
                </div>
              </section>

              <!--
                「追问建议」开关。
                放在基本设置而不是全局提示词旁边：它不是一个提示词，而是一个
                成本/体验取舍 —— 每轮结束都要额外发一次短请求，用户有权关掉。
              -->
              <section class="general-card follow-up-card">
                <div class="general-card-main">
                  <h4>{{ t("agent.followUpSectionTitle") }}</h4>
                  <p>{{ t("agent.followUpSectionDesc") }}</p>
                </div>
                <label class="toggle-switch">
                  <input
                    type="checkbox"
                    :checked="followUpSuggestionsEnabled"
                    @change="setFollowUpSuggestionsEnabled(($event.target as HTMLInputElement).checked)"
                  />
                  <span class="toggle-track" aria-hidden="true">
                    <span class="toggle-thumb" />
                  </span>
                  <span class="toggle-label">
                    {{
                      followUpSuggestionsEnabled
                        ? t("agent.followUpEnabled")
                        : t("agent.followUpDisabled")
                    }}
                  </span>
                </label>
              </section>
            </div>

            <div
              v-if="settingsSection === 'globalPrompt'"
              class="settings-panel settings-panel-global-prompt"
            >
              <h3 class="settings-panel-title">
                {{ t("agent.settingsSectionGlobalPrompt") }}
              </h3>
              <section class="general-card global-prompt-card">
                <div class="general-card-main global-prompt-main">
                  <h4>{{ t("agent.globalPromptTitle") }}</h4>
                  <p>{{ t("agent.globalPromptDesc") }}</p>
                  <textarea
                    v-model="settingsDraft.globalPrompt"
                    class="global-prompt-textarea"
                    rows="14"
                    spellcheck="false"
                    :placeholder="t('agent.globalPromptPlaceholder')"
                  />
                </div>
              </section>
            </div>

            <div v-if="settingsSection === 'models'" class="settings-panel">
              <h3 class="settings-panel-title">
                {{ t("agent.settingsSectionModels") }}
              </h3>
              <div class="model-settings-layout">
                <aside class="model-list-panel">
                  <button type="button" class="add-model-btn" @click="addModel">
                    {{ t("agent.addModel") }}
                  </button>
                  <div class="model-list">
                    <button
                      v-for="model in settingsDraft.models"
                      :key="model.id"
                      type="button"
                      class="model-list-item"
                      :class="{ active: model.id === editingModelId }"
                      @click="editingModelId = model.id"
                    >
                      <span class="model-list-name">{{
                        labelModel(model)
                      }}</span>
                      <span
                        v-if="model.id === settingsDraft.activeModelId"
                        class="model-list-badge"
                        >{{ t("agent.defaultModel") }}</span
                      >
                    </button>
                  </div>
                </aside>

                <div v-if="editingModel" class="model-form">
                  <div class="field">
                    <span>{{ t("agent.modelName") }}</span>
                    <input
                      v-model="editingModel.name"
                      type="text"
                      :placeholder="t('agent.modelNamePlaceholder')"
                    />
                  </div>
                  <div class="field">
                    <span>{{ t("agent.protocol") }}</span>
                    <div
                      class="protocol-option-grid"
                      role="radiogroup"
                      :aria-label="t('agent.protocol')"
                    >
                      <button
                        v-for="p in protocols"
                        :key="p.value"
                        type="button"
                        class="protocol-option"
                        :class="{ active: editingModel.protocol === p.value }"
                        role="radio"
                        :aria-checked="editingModel.protocol === p.value"
                        @click="editingModel.protocol = p.value"
                      >
                        <span class="protocol-option-badge">
                          {{ p.value === "openai" ? "OA" : "A" }}
                        </span>
                        <span class="protocol-option-copy">
                          <strong>{{ t(p.labelKey) }}</strong>
                          <small>
                            {{
                              p.value === "openai"
                                ? t("agent.protocolOpenaiHint")
                                : t("agent.protocolAnthropicHint")
                            }}
                          </small>
                        </span>
                      </button>
                    </div>
                  </div>
                  <div class="field">
                    <span>{{ t("agent.baseUrl") }}</span>
                    <input
                      v-model="editingModel.baseUrl"
                      type="text"
                      :placeholder="t('agent.baseUrlHint')"
                    />
                  </div>
                  <div class="field">
                    <span>{{ t("agent.apiKey") }}</span>
                    <div class="secret-input">
                      <input
                        v-model="editingModel.apiKey"
                        :type="apiKeyVisible ? 'text' : 'password'"
                        autocomplete="off"
                        spellcheck="false"
                      />
                      <button
                        type="button"
                        class="secret-input-toggle"
                        :class="{ 'is-visible': apiKeyVisible }"
                        :aria-label="
                          apiKeyVisible
                            ? t('agent.apiKeyHide')
                            : t('agent.apiKeyShow')
                        "
                        :title="
                          apiKeyVisible
                            ? t('agent.apiKeyHide')
                            : t('agent.apiKeyShow')
                        "
                        :aria-pressed="apiKeyVisible"
                        @click="apiKeyVisible = !apiKeyVisible"
                      >
                        <svg
                          v-if="apiKeyVisible"
                          viewBox="0 0 16 16"
                          aria-hidden="true"
                        >
                          <path
                            fill="currentColor"
                            d="M8 3c3.28 0 5.86 2.13 6.86 4.55a.8.8 0 0 1 0 .9C13.86 10.87 11.28 13 8 13S2.14 10.87 1.14 8.45a.8.8 0 0 1 0-.9C2.14 5.13 4.72 3 8 3Zm0 1.2c-2.52 0-4.62 1.56-5.55 3.5.93 1.94 3.03 3.5 5.55 3.5s4.62-1.56 5.55-3.5C12.62 5.76 10.52 4.2 8 4.2Zm0 1.1a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8Zm0 1.2a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z"
                          />
                        </svg>
                        <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                          <path
                            fill="currentColor"
                            d="M2.4 1.6 14.4 13.6l-.8.8-2.32-2.32A7.6 7.6 0 0 1 8 13C4.72 13 2.14 10.87 1.14 8.45a.8.8 0 0 1 0-.9 8.4 8.4 0 0 1 2.6-3.3L1.6 2.4l.8-.8Zm2.02 3.6A7.2 7.2 0 0 0 2.45 8c.93 1.94 3.03 3.5 5.55 3.5.94 0 1.82-.22 2.6-.6L9.5 9.83a2.4 2.4 0 0 1-3.33-3.33L4.42 5.2ZM8 3c3.28 0 5.86 2.13 6.86 4.55a.8.8 0 0 1 0 .9 8.5 8.5 0 0 1-1.9 2.6l-.86-.86c.5-.5.9-1.1 1.2-1.74C12.4 6.51 10.4 5.05 8 5.05c-.4 0-.78.04-1.15.11L5.9 4.22A8 8 0 0 1 8 3Z"
                          />
                        </svg>
                      </button>
                    </div>
                    <small>{{ t("agent.apiKeyHint") }}</small>
                  </div>
                  <div class="field">
                    <span>{{ t("agent.modelId") }}</span>
                    <input
                      v-model="editingModel.modelId"
                      type="text"
                      :placeholder="t('agent.modelIdPlaceholder')"
                    />
                  </div>
                  <div class="field">
                    <span>{{ t("agent.modelContextLength") }}</span>
                    <input
                      v-model.number="editingModel.contextLength"
                      type="number"
                      min="1"
                      step="1000"
                      :placeholder="String(DEFAULT_MODEL_CONTEXT_LENGTH)"
                      @blur="normalizeContextLength(editingModel)"
                    />
                    <small>{{ t("agent.modelContextLengthHint") }}</small>
                  </div>
                  <section class="model-advanced-section">
                    <h4 class="model-advanced-title">
                      {{ t("agent.modelReasoningSettings") }}
                    </h4>
                    <div class="field">
                      <span>{{ t("agent.modelReasoningDepth") }}</span>
                      <div
                        class="reasoning-option-grid"
                        role="radiogroup"
                        :aria-label="t('agent.modelReasoningDepth')"
                      >
                        <button
                          v-for="option in reasoningOptions"
                          :key="option.value"
                          type="button"
                          class="reasoning-option"
                          :class="{
                            active:
                              editingModel.reasoningEffort === option.value,
                          }"
                          role="radio"
                          :aria-checked="
                            editingModel.reasoningEffort === option.value
                          "
                          @click="editingModel.reasoningEffort = option.value"
                        >
                          {{ t(option.labelKey) }}
                        </button>
                      </div>
                      <small>{{ t("agent.modelReasoningDepthHint") }}</small>
                    </div>
                    <div class="field">
                      <span>{{ t("agent.modelRequestParams") }}</span>
                      <textarea
                        v-model="editingModel.requestParams"
                        class="model-request-params"
                        rows="4"
                        spellcheck="false"
                        :placeholder="t('agent.modelRequestParamsPlaceholder')"
                      />
                      <small>{{ t("agent.modelRequestParamsHint") }}</small>
                    </div>
                  </section>
                  <div class="model-form-actions">
                    <div class="default-model">
                      <input
                        :key="editingModel.id"
                        type="radio"
                        name="default-model"
                        :checked="isDefaultModel(editingModel.id)"
                        @change="setDefaultModel(editingModel.id)"
                      />
                      <span>{{ t("agent.setAsDefault") }}</span>
                    </div>
                    <button
                      type="button"
                      class="delete-model-btn"
                      :disabled="settingsDraft.models.length <= 1"
                      @click="deleteModel(editingModel.id)"
                    >
                      {{ t("agent.deleteModel") }}
                    </button>
                  </div>
                </div>
              </div>

              <section class="web-search-settings">
                <h4 class="web-search-settings-title">
                  {{ t("agent.webSearchSettingsTitle") }}
                </h4>
                <div class="field">
                  <span>{{ t("agent.webSearchCookie") }}</span>
                  <textarea
                    class="web-search-cookie"
                    v-model="settingsDraft.baiduSearchCookie"
                    rows="3"
                    :placeholder="t('agent.webSearchCookiePlaceholder')"
                  />
                  <small class="web-search-cookie-hint">
                    <span>{{ t("agent.webSearchCookieHowTo") }}</span>
                    <span
                      type="button"
                      class="web-search-cookie-howto"
                      :aria-expanded="cookieGuideVisible"
                      @mouseenter="showCookieGuide"
                      @mouseleave="scheduleHideCookieGuide"
                      @focus="showCookieGuide"
                      @blur="scheduleHideCookieGuide"
                      @click.stop
                    >
                      {{ t("agent.webSearchCookieHowToLink") }}
                    </span>
                    <span>{{ t("agent.webSearchCookieHint") }}</span>
                  </small>
                </div>
              </section>
            </div>

            <ModelUsageSqlitePanel
              v-if="settingsSection === 'modelUsageSqlite'"
              ref="modelUsageSqlitePanelRef"
              class="settings-panel settings-panel-usage"
            />

            <ModelLogSqlitePanel
              v-if="settingsSection === 'modelLogsSqlite'"
              ref="modelLogSqlitePanelRef"
              class="settings-panel settings-panel-logs"
            />

            <SessionHistoryPanel
              v-if="settingsSection === 'sessions'"
              ref="sessionHistoryPanelRef"
              class="settings-panel settings-panel-sessions"
              @open-session="emit('open-session', $event)"
            />

            <ScheduledTasksPanel
              v-if="settingsSection === 'scheduledTasks'"
              ref="scheduledTasksPanelRef"
              class="settings-panel settings-panel-scheduled-tasks"
            />

            <GlobalSkillsPanel
              v-if="settingsSection === 'skills'"
              ref="globalSkillsPanelRef"
              class="settings-panel settings-panel-skills"
            />

            <McpServicesPanel
              v-if="settingsSection === 'mcpServices'"
              ref="mcpServicesPanelRef"
              class="settings-panel settings-panel-mcp"
            />

            <CodeReviewRulesPanel
              v-if="settingsSection === 'codeReviewRules'"
              class="settings-panel settings-panel-code-review-rules"
            />

            <DataRecordsPanel
              v-if="settingsSection === 'dataRecords'"
              class="settings-panel settings-panel-data-records"
            />

            <CacheClearPanel
              v-if="settingsSection === 'cacheClear'"
              class="settings-panel settings-panel-cache-clear"
              @cleared="emit('cache-cleared', $event)"
            />

            <div
              v-if="settingsSection === 'general' || settingsSection === 'models' || settingsSection === 'globalPrompt'"
              class="modal-actions"
            >
              <!-- <button
                type="button"
                :disabled="savingConfig"
                @click="show = false"
              >
                {{ t("common.cancel") }}
              </button> -->
              <button
                type="button"
                class="btn-primary"
                :disabled="savingConfig"
                @click="emit('save')"
              >
                {{ savingConfig ? t("common.loading") : t("common.save") }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Transition>

  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="show && updateDialogVisible" class="update-dialog-overlay">
        <div class="update-dialog" role="dialog" aria-modal="true">
          <h3>{{ t("agent.updateDialogTitle") }}</h3>
          <p class="update-dialog-desc">
            {{ t("agent.updateDialogDesc") }}
          </p>
          <div class="update-version-box">
            <div>
              <span>{{ t("agent.currentVersion") }}</span>
              <strong>{{
                updateCheckResult?.currentVersion || currentVersion || "--"
              }}</strong>
            </div>
            <div>
              <span>{{ t("agent.latestVersion") }}</span>
              <strong>{{ updateCheckResult?.latestVersion || "--" }}</strong>
            </div>
          </div>
          <p
            v-if="updateCheckResult?.info?.description"
            class="update-description"
          >
            {{ updateCheckResult.info.description }}
          </p>
          <div
            v-if="updateInstalling || updateProgress > 0"
            class="update-progress-wrap"
          >
            <div class="update-progress-meta">
              <span class="meta-title">{{
                updateMessage || t("agent.updateInstalling")
              }}</span>
              <strong>{{ updateProgress }}%</strong>
            </div>
            <div class="update-progress-track">
              <div
                class="update-progress-bar"
                :style="{ width: `${updateProgress}%` }"
              ></div>
            </div>
          </div>
          <div v-if="updateError" class="modal-error update-dialog-message">
            {{ updateError }}
          </div>
          <div
            v-if="updateSuccess && updateProgress >= 100"
            class="modal-success update-dialog-message update-restart-message"
          >
            <span>{{ updateSuccess }}</span>
            <strong v-if="updateRestartCountdown > 0">
              {{
                t("agent.updateRestartCountdown", {
                  seconds: updateRestartCountdown,
                })
              }}
            </strong>
          </div>
          <div class="update-dialog-actions">
            <button
              v-if="updateProgress < 100"
              type="button"
              :disabled="updateInstalling"
              @click="updateDialogVisible = false"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              v-if="updateProgress < 100"
              type="button"
              class="btn-primary"
              :disabled="updateInstalling"
              @click="installUpdate"
            >
              {{
                updateInstalling
                  ? t("agent.updateInstalling")
                  : t("agent.updateNow")
              }}
            </button>
            <button
              v-else
              type="button"
              class="btn-primary"
              @click="updateDialogVisible = false"
            >
              {{ t("common.close") }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>

  <Teleport to="body">
    <Transition name="cookie-guide">
      <div
        v-if="cookieGuideVisible && show"
        ref="cookieGuidePopoverRef"
        class="cookie-guide-popover"
        :class="`cookie-guide-popover--${cookieGuidePos.placement}`"
        :style="{
          left: `${cookieGuidePos.x}px`,
          top: `${cookieGuidePos.y}px`,
          '--guide-arrow-x': `${cookieGuidePos.arrowX}px`,
        }"
        @mouseenter="clearCookieGuideHideTimer"
        @mouseleave="scheduleHideCookieGuide"
      >
        <div class="cookie-guide-popover-header">
          <span class="cookie-guide-popover-badge">{{
            t("agent.webSearchCookieGuideBadge")
          }}</span>
          <span class="cookie-guide-popover-title">{{
            t("agent.webSearchCookieGuideTitle")
          }}</span>
        </div>
        <div class="cookie-guide-popover-body">
          <div class="cookie-guide-img-wrap">
            <img
              :src="BAIDU_COOKIE_GUIDE_SRC"
              :alt="t('agent.webSearchCookieGuideAlt')"
              width="1024"
              height="557"
              decoding="sync"
            />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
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

.modal {
  width: min(480px, 90vw);
  padding: 1.5rem;
  background: var(--surface);
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-float);
}

.modal-settings {
  width: min(1200px, 80vw);
  padding: 0;
  overflow: hidden;
}

.settings-shell {
  display: grid;
  grid-template-columns: 210px 1fr;
  grid-template-rows: minmax(0, 1fr);
  height: 85vh;
  overflow: hidden;
}

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1rem 0.75rem;
  border-right: 1px solid var(--border);
  background: linear-gradient(180deg, var(--bg) 0%, var(--bg-base) 100%);
  min-height: 0;
  overflow: hidden;
}

.settings-back {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  align-self: flex-start;
  padding: 0.35rem 0.5rem;
  font-size: 13px;
  color: var(--text-secondary);
}

.settings-back svg {
  width: 1rem;
  height: 1rem;
}

.settings-nav-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.settings-nav-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  padding: 0.6rem 0.65rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  text-align: left;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-secondary);
  box-shadow: none;
}

.settings-nav-item:hover:not(.active) {
  background: var(--surface-raised);
  color: var(--text);
  transform: none;
  box-shadow: var(--shadow-raised-sm);
}

.settings-nav-item.active {
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.28);
  color: var(--primary-hover);
  box-shadow: var(--shadow-inset-sm);
  transform: none;
}

.settings-nav-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.1rem;
  height: 1.1rem;
  flex-shrink: 0;
}

.settings-nav-icon svg {
  width: 1rem;
  height: 1rem;
}

.settings-nav-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.settings-nav-footnote {
  margin: 0;
  padding-top: 0.5rem;
  border-top: 1px solid var(--border);
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-faint);
}

.settings-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: 1.25rem 1.5rem 1.1rem;
  overflow: hidden;
}

.settings-main-header {
  margin-bottom: 1rem;
}

.settings-main-header h2 {
  margin: 0;
}

.settings-main-desc {
  margin: 0.35rem 0 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-muted);
}

.settings-main-help-link {
  display: inline-flex;
  align-items: center;
  margin-left: 0.75rem;
  color: var(--primary-hover);
  font-weight: 700;
  text-decoration: none;
}

.settings-main-help-link:hover {
  text-decoration: underline;
}

.settings-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.settings-panel-logs {
  padding-top: 0.15rem;
  overflow: hidden;
}

.settings-main--usage,
.settings-main--logs {
  overflow: hidden;
  padding-bottom: 0.85rem;
}

.settings-main--usage .settings-main-header,
.settings-main--logs .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-main--logs .settings-panel-logs {
  flex: 1;
  min-height: 0;
}

.settings-panel-usage {
  flex: 1;
  min-height: 0;
  padding-top: 0.15rem;
  overflow-y: auto;
}

.settings-panel-sessions {
  padding-top: 0.15rem;
  overflow: hidden;
}

.settings-main--sessions {
  overflow: hidden;
  padding-bottom: 0.85rem;
}

.settings-main--sessions .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-main--sessions .settings-panel-sessions {
  flex: 1;
  min-height: 0;
}

.settings-main--scheduled-tasks {
  overflow: hidden;
  padding-bottom: 0.85rem;
}

.settings-main--scheduled-tasks .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-panel-scheduled-tasks {
  padding-top: 0.15rem;
  overflow: hidden;
}

.settings-main--scheduled-tasks .settings-panel-scheduled-tasks {
  flex: 1;
  min-height: 0;
}

.settings-main--skills,
.settings-main--mcp,
.settings-main--code-review-rules,
.settings-main--data-records,
.settings-main--cache-clear {
  overflow: hidden;
  padding-bottom: 0.85rem;
}

.settings-main--cache-clear .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-main--cache-clear .settings-panel-cache-clear {
  flex: 1;
  min-height: 0;
}

.settings-main--code-review-rules .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-main--code-review-rules .settings-panel-code-review-rules {
  flex: 1;
  min-height: 0;
}

.settings-main--data-records .settings-main-header {
  flex-shrink: 0;
  margin-bottom: 0.65rem;
}

.settings-main--data-records .settings-panel-data-records {
  flex: 1;
  min-height: 0;
}

.settings-main--skills .settings-panel-skills,
.settings-main--mcp .settings-panel-mcp {
  flex: 1;
  min-height: 0;
}

.settings-panel-title {
  margin: 0 0 0.75rem;
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-secondary);
}

.settings-panel-general {
  gap: 0.85rem;
  overflow-y: auto;
}

.settings-main--global-prompt {
  overflow: hidden;
}

.settings-panel-global-prompt {
  gap: 0.85rem;
  overflow: hidden;
}

.general-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg-deep) 68%, transparent);
  box-shadow: var(--shadow-inset-sm);
}

.general-card-main {
  min-width: 0;
}

.general-card h4 {
  margin: 0;
  font-size: 15px;
  color: var(--text-heading);
}

.general-card p {
  margin: 0.35rem 0 0.75rem;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-muted);
}

.agent-mode-card {
  align-items: stretch;
  flex-direction: column;
}

.agent-mode-main {
  min-width: 0;
  width: 100%;
}

.agent-mode-list {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  margin-top: 0.75rem;
}

.agent-mode-item {
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  padding: 0.75rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  cursor: pointer;
}

.agent-mode-item.selected {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(248, 240, 230, 0.75);
}

.agent-mode-item input[type='radio'] {
  margin-top: 0.15rem;
  width: 1rem;
  height: 1rem;
  accent-color: var(--primary);
  flex-shrink: 0;
}

.agent-mode-item-body {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
  flex: 1;
}

.agent-mode-item-title {
  font-size: 14px;
  font-weight: 650;
  color: var(--text);
}

.agent-mode-item-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.agent-mode-hint {
  margin: 0.6rem 0 0;
  font-size: 12px;
  color: var(--text-muted);
}

/* ---------------------------------------------------------------- 追问建议开关 */

.toggle-switch {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  flex-shrink: 0;
  cursor: pointer;
  user-select: none;
}

/* 原生 checkbox 只作为可访问性与键盘可达的载体，视觉全部交给下面两条轨道。 */
.toggle-switch input[type='checkbox'] {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  overflow: hidden;
  white-space: nowrap;
}

.toggle-track {
  position: relative;
  display: inline-block;
  width: 38px;
  height: 21px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-deep) 85%, transparent);
  box-shadow: var(--shadow-inset-sm);
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.toggle-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--surface-raised);
  box-shadow: 0 1px 3px rgba(82, 68, 52, 0.28);
  transition: transform var(--transition-fast);
}

.toggle-switch input[type='checkbox']:checked + .toggle-track {
  border-color: rgba(184, 149, 106, 0.55);
  background: rgba(184, 149, 106, 0.28);
}

.toggle-switch input[type='checkbox']:checked + .toggle-track .toggle-thumb {
  transform: translateX(17px);
}

/* 键盘用户必须看得见焦点：视觉开关把原生 checkbox 藏了，焦点环要补到轨道上。 */
.toggle-switch input[type='checkbox']:focus-visible + .toggle-track {
  outline: none;
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.35);
}

.toggle-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}

.global-prompt-card {
  flex: 1;
  min-height: 0;
  align-items: stretch;
}

.global-prompt-main {
  display: flex;
  flex-direction: column;
  min-height: 0;
  width: 100%;
}

.global-prompt-textarea {
  flex: 1;
  width: 100%;
  min-height: 18rem;
  box-sizing: border-box;
  margin-top: 0.75rem;
  padding: 0.75rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  resize: vertical;
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 13.5px;
  line-height: 1.55;
}

.global-prompt-textarea:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 1px var(--primary-ring);
}

.version-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.25rem;
  font-size: 12.5px;
  color: var(--text-muted);
}

.version-row strong {
  color: var(--text-secondary);
}

.update-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 101;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(27, 23, 18, 0.36);
  backdrop-filter: blur(7px);
}

.update-dialog {
  width: min(460px, calc(100vw - 2rem));
  padding: 1.15rem;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xl);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.update-dialog h3 {
  margin: 0;
  font-size: 17px;
  color: var(--text-heading);
}

.update-dialog-desc,
.update-description {
  margin: 0.55rem 0 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-muted);
}

.update-version-box {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.65rem;
  margin-top: 0.9rem;
}

.update-version-box > div {
  padding: 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-deep);
}

.update-version-box span,
.update-version-box strong {
  display: block;
}

.update-version-box span {
  font-size: 11.5px;
  color: var(--text-faint);
}

.update-version-box strong {
  margin-top: 0.25rem;
  font-size: 14.5px;
  color: var(--text-secondary);
}

.update-progress-wrap {
  margin-top: 1rem;
}

.update-progress-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.4rem;
  font-size: 12.5px;
  color: var(--text-muted);
}

.update-progress-meta .meta-title {
  max-width: 300px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.update-progress-track {
  height: 0.55rem;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--border) 55%, transparent);
}

.update-progress-bar {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--primary), var(--primary-hover));
  transition: width 0.25s ease;
}

.update-dialog-message {
  margin-top: 0.8rem;
}

.update-restart-message {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.update-restart-message strong {
  color: #32744a;
  font-size: 12.5px;
  font-weight: 700;
  white-space: nowrap;
}

.update-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
  margin-top: 1rem;
}

.model-settings-layout {
  display: grid;
  grid-template-columns: 200px 1fr;
  gap: 1rem;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.model-list-panel {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  border-right: 1px solid var(--border);
  padding-right: 1rem;
  min-height: 0;
  padding-top: 5px;
  overflow: hidden;
}

.add-model-btn {
  width: 97%;
  margin: 0 auto;
  font-size: 13px;
}

.model-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.model-list-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.2rem;
  width: 90%;
  margin: 0 auto;
  padding: 0.55rem 0.65rem;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.model-list-item:hover,
.model-list-item.active {
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.3);
  box-shadow: var(--shadow-inset-sm);
}

.model-list-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.model-list-badge {
  font-size: 10.5px;
  color: var(--primary);
}

.model-form {
  min-width: 0;
  overflow-y: auto;
  padding-right: 0.15rem;
}

.model-form-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-top: 0.25rem;
}

.model-advanced-section {
  margin: 1rem 0;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--bg-deep) 72%, transparent);
}

.model-advanced-title {
  margin: 0 0 0.75rem;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-heading);
}

.model-request-params {
  min-height: 6.5rem;
}

.default-model {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 13px;
  color: var(--text-secondary);
}

.delete-model-btn {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.3);
  font-size: 13px;
  background: var(--danger-light);
}

.delete-model-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.modal h2 {
  margin: 0 0 1.25rem;
  font-family: var(--font-ui);
  font-size: var(--text-2xl);
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text-heading);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 1rem;
  font-size: var(--text-base);
}

.field > span {
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--text-secondary);
}

.modal-error {
  margin-bottom: 1rem;
  padding: 0.6rem 0.75rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13.5px;
  border: 1px solid rgba(199, 91, 91, 0.25);
  white-space: pre-wrap;
}

.modal-success {
  margin-bottom: 1rem;
  padding: 0.6rem 0.75rem;
  border-radius: 6px;
  background: var(--success-bg);
  color: var(--success-text);
  font-size: 13.5px;
  border: 1px solid var(--success-border);
}

.field input,
.field select,
.field textarea {
  padding: 0.55rem 0.8rem;
  border: 1px solid var(--border);
  width: 99%;
  margin: 0 auto;
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
}

.field input[type="number"] {
  appearance: textfield;
  -moz-appearance: textfield;
}

.field input[type="number"]::-webkit-outer-spin-button,
.field input[type="number"]::-webkit-inner-spin-button {
  margin: 0;
  -webkit-appearance: none;
}

.field textarea {
  resize: vertical;
  min-height: 4.5rem;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 13.5px;
  line-height: 1.45;
}

.field input:focus,
.field select:focus,
.field textarea:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 1px var(--primary-ring);
}

.protocol-option-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.62rem;
  width: 99%;
  margin: 0 auto;
}

.protocol-option {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  min-height: 4.35rem;
  padding: 0.72rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 14px;
  color: var(--text);
  text-align: left;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.78),
    rgba(243, 240, 234, 0.72)
  );
  box-shadow: var(--shadow-raised-sm);
  cursor: pointer;
  transition:
    border-color var(--transition-normal),
    box-shadow var(--transition-normal),
    transform var(--transition-fast),
    background var(--transition-normal);
}

.protocol-option:hover {
  border-color: rgba(184, 149, 106, 0.34);
  transform: translateY(-1px);
}

.protocol-option.active {
  border-color: rgba(184, 149, 106, 0.52);
  background: linear-gradient(
    145deg,
    rgba(255, 252, 247, 0.98),
    rgba(184, 149, 106, 0.12)
  );
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 2px rgba(184, 149, 106, 0.12);
}

.protocol-option-badge {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 2.2rem;
  height: 2.2rem;
  border-radius: 12px;
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 800;
  background: rgba(184, 149, 106, 0.12);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.55);
}

.protocol-option.active .protocol-option-badge {
  color: #fffaf2;
  background: linear-gradient(135deg, var(--primary), #8f6746);
}

.protocol-option-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.protocol-option-copy strong {
  overflow: hidden;
  font-size: var(--text-base);
  font-weight: 750;
  color: var(--text-heading);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.protocol-option-copy small {
  overflow: hidden;
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reasoning-option-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  width: 99%;
  margin: 0 auto;
  padding: 0.45rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 16px;
  background: rgba(235, 230, 222, 0.42);
  box-shadow: var(--shadow-inset-sm);
}

.reasoning-option {
  flex: 1 1 4.5rem;
  min-width: 4.5rem;
  padding: 0.52rem 0.7rem;
  border: 1px solid transparent;
  border-radius: 12px;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 700;
  background: transparent;
  cursor: pointer;
  transition:
    color var(--transition-fast),
    background var(--transition-fast),
    border-color var(--transition-fast),
    box-shadow var(--transition-fast),
    transform var(--transition-fast);
}

.reasoning-option:hover {
  color: var(--primary-hover);
  background: rgba(255, 252, 247, 0.72);
}

.reasoning-option.active {
  color: #fffaf2;
  border-color: rgba(143, 103, 70, 0.12);
  background: linear-gradient(135deg, var(--primary), #8f6746);
  box-shadow: 0 8px 18px rgba(143, 103, 70, 0.18);
  transform: translateY(-1px);
}

.default-model input[type="radio"] {
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--primary);
  cursor: pointer;
}

.web-search-settings {
  margin-top: 1.5rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--border);
}

.web-search-settings-title {
  margin: 0 0 0.75rem;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-heading);
}

.web-search-cookie {
  width: 99%;
  margin: 0 auto;
}

.web-search-cookie-hint {
  display: block;
  line-height: 1.55;
  font-size: 13px;
}

.web-search-cookie-howto {
  margin: 0 0.2rem;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  font-size: inherit;
  font-weight: 600;
  color: var(--primary);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: help;
}

.web-search-cookie-howto:hover,
.web-search-cookie-howto:focus-visible {
  color: var(--primary-strong, var(--primary));
}

.field small {
  color: var(--text-muted);
  font-size: 12px;
}

/* API Key 明文 / 密文切换 */
.secret-input {
  position: relative;
  width: 99%;
  margin: 0 auto;
  display: flex;
  align-items: center;
}

.secret-input input {
  width: 100%;
  margin: 0;
  padding-right: 2.4rem;
}

.secret-input-toggle {
  position: absolute;
  right: 0.2rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  cursor: pointer;
  transition:
    color var(--transition-fast, 0.15s ease),
    background var(--transition-fast, 0.15s ease);
}

.secret-input-toggle svg {
  width: 1rem;
  height: 1rem;
}

.secret-input-toggle:hover,
.secret-input-toggle:focus-visible {
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.12);
  transform: none;
  box-shadow: none;
}

.secret-input-toggle.is-visible {
  color: var(--primary);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: auto;
  padding-top: 1rem;
}
</style>

<style>
.cookie-guide-popover {
  --guide-arrow-x: 50%;
  position: fixed;
  z-index: 200;
  width: min(480px, calc(100vw - 32px));
  border-radius: 14px;
  border: 1px solid rgba(184, 149, 106, 0.28);
  background: linear-gradient(
    180deg,
    rgba(255, 252, 247, 0.98) 0%,
    rgba(252, 248, 242, 0.96) 100%
  );
  box-shadow:
    0 4px 6px rgba(58, 54, 50, 0.04),
    0 18px 48px rgba(58, 54, 50, 0.16),
    0 0 0 1px rgba(255, 255, 255, 0.65) inset;
  pointer-events: auto;
  overflow: hidden;
  backdrop-filter: blur(12px);
}

.cookie-guide-popover::after {
  content: "";
  position: absolute;
  left: var(--guide-arrow-x);
  width: 12px;
  height: 12px;
  transform: translateX(-50%) rotate(45deg);
  background: linear-gradient(135deg, #fffdfa 0%, #fcf8f2 100%);
  border: 1px solid rgba(184, 149, 106, 0.28);
  box-shadow: 3px 3px 10px rgba(58, 54, 50, 0.1);
  pointer-events: none;
}

.cookie-guide-popover--above::after {
  bottom: -7px;
  border-top: none;
  border-left: none;
}

.cookie-guide-popover--below::after {
  top: -7px;
  border-bottom: none;
  border-right: none;
  box-shadow: -2px -2px 8px rgba(58, 54, 50, 0.08);
}

.cookie-guide-popover-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.55rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.14);
  background: rgba(248, 240, 230, 0.55);
}

.cookie-guide-popover-badge {
  flex-shrink: 0;
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.16);
  font-family: var(--font-ui, system-ui, sans-serif);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--primary, #b8956a);
}

.cookie-guide-popover-title {
  font-family: var(--font-ui, system-ui, sans-serif);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary, #6b6560);
}

.cookie-guide-popover-body {
  padding: 0.55rem;
  background: rgba(255, 255, 255, 0.45);
}

.cookie-guide-img-wrap {
  width: 100%;
  aspect-ratio: 1024 / 557;
  max-height: min(340px, 46vh);
  border-radius: 10px;
  border: 1px solid rgba(184, 149, 106, 0.12);
  box-shadow:
    0 1px 2px rgba(58, 54, 50, 0.06),
    0 8px 24px rgba(58, 54, 50, 0.08);
  overflow: hidden;
  background: rgba(255, 255, 255, 0.72);
  box-sizing: border-box;
}

.cookie-guide-img-wrap img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.cookie-guide-enter-active {
  transition:
    opacity 0.22s ease,
    transform 0.26s cubic-bezier(0.22, 1, 0.36, 1);
}

.cookie-guide-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.18s ease;
}

.cookie-guide-enter-from,
.cookie-guide-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.96);
}

.cookie-guide-popover--above.cookie-guide-enter-from,
.cookie-guide-popover--above.cookie-guide-leave-to {
  transform: translateY(8px) scale(0.96);
}

.cookie-guide-popover--below.cookie-guide-enter-from,
.cookie-guide-popover--below.cookie-guide-leave-to {
  transform: translateY(-8px) scale(0.96);
}
</style>

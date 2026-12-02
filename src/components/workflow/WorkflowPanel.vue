<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { isIpcAvailable } from "@/bridge/client";
import type { AgentConfig } from "@shared/agents/types";
import type {
  WorkflowDefinition,
  WorkflowMeta,
  WorkflowRun,
} from "@shared/workflow/types";
import { getParallelOutputHandles } from "@shared/workflow/node-meta";
import { parseWorkflowRunInput } from "@shared/workflow/run-input";
import WorkflowSidebar from "./WorkflowSidebar.vue";
import WorkflowVersionPicker from "./WorkflowVersionPicker.vue";
import WorkflowCanvas from "./WorkflowCanvas.vue";
import WorkflowInspector from "./WorkflowInspector.vue";
import WorkflowConfirmModals from "./WorkflowConfirmModals.vue";
import WorkflowRunPanel from "./WorkflowRunPanel.vue";
import WorkflowShareModal from "./WorkflowShareModal.vue";
import FloatingTooltip from "@/components/agent/FloatingTooltip.vue";
import { useToast } from "@/composables/useToast";
import { useFloatingTooltip } from "@/composables/useFloatingTooltip";
import { sleep } from "@/utils/async";

const { t, te } = useI18n({ useScope: "global" });
const toast = useToast();
const {
  tooltip: runTooltip,
  show: showRunTooltip,
  hide: hideRunTooltip,
} = useFloatingTooltip();

const workflows = ref<WorkflowMeta[]>([]);
const workflow = ref<WorkflowDefinition | null>(null);
const agentConfig = ref<AgentConfig>({
  models: [],
  activeModelId: "",
});
const selectedNodeIds = ref<string[]>([]);
const selectedEdgeId = ref<string | null>(null);
const saving = ref(false);
const savingMode = ref<"save" | "version" | null>(null);
const running = ref(false);
const error = ref("");
const lastRun = ref<WorkflowRun | null>(null);
const activeRunningLabel = ref("");
let unsubscribeRunProgress: (() => void) | null = null;
let unsubscribeLibraryChanged: (() => void) | null = null;
const showCreateModal = ref(false);
const createName = ref("");
const pendingDeleteId = ref<string | null>(null);
const showTemplateModal = ref(false);
const templateName = ref("");
const versions = ref<number[]>([]);
const viewingVersion = ref<number | null>(null);
const savedWorkflowName = ref("");
const savedWorkflowDescription = ref("");
const imeComposing = ref(false);
const pendingNameBlurCommit = ref(false);

/* ---------------------------------------------------------------- 分享 */

/*
 * 分享状态分成两摊：
 *  - 「这条工作流已经分享出去的那把秘钥」= `shareKey`，它是**服务端的真实状态**，
 *    打开弹窗时从主进程记账里回读（见 refreshShareState）—— 换台机器、或者上一次
 *    操作没落盘，这里显示的仍是真正能用出去的那把；
 *  - 「这一次打开弹窗后发生的动作结果」= `shareError` / `shareCreated` / `shareLoading`，
 *    只描述刚刚那一次请求。
 * 两者分开放，是因为它们的生命周期完全不同：秘钥跟着工作流走，结果跟着弹窗走。
 */
const shareModalOpen = ref(false);
const shareMode = ref<"send" | "receive">("send");
const shareKey = ref("");
const shareUpdatedAt = ref("");
const shareCreated = ref(false);
const shareLoading = ref(false);
const shareResetting = ref(false);
const shareError = ref("");
/** 接收成功后落到本机的那条工作流（决定接收弹窗显示「输入框」还是「成功态」）。 */
const receivedWorkflowId = ref("");
const receivedWorkflowName = ref("");

const hasConfiguredAgentModel = computed(() =>
  agentConfig.value.models.some(
    (model) =>
      model.baseUrl.trim() && model.apiKey.trim() && model.modelId.trim(),
  ),
);

watch(
  () => workflow.value?.id,
  () => {
    savedWorkflowName.value = workflow.value?.name ?? "";
    savedWorkflowDescription.value = workflow.value?.description ?? "";
    imeComposing.value = false;
    pendingNameBlurCommit.value = false;
  },
);

const RUN_PANEL_HEIGHT_DEFAULT = 260;
const RUN_PANEL_HEIGHT_MIN = 120;
const RUN_PANEL_HEADER_HEIGHT = 37;
const RUN_PANEL_CANVAS_MIN = 160;

const SIDEBAR_WIDTH_DEFAULT = 240;
const SIDEBAR_WIDTH_MIN = 180;
const SIDEBAR_WIDTH_MAX = 380;
const SIDEBAR_MAIN_MIN = 520;
const SIDEBAR_WIDTH_STORAGE_KEY = "8-forge-ai-workflow-sidebar-width";

const INSPECTOR_WIDTH_DEFAULT = 300;
const INSPECTOR_WIDTH_MIN = 240;
const INSPECTOR_WIDTH_MAX = 520;
const INSPECTOR_MAIN_MIN = 580;
const INSPECTOR_WIDTH_STORAGE_KEY = "8-forge-ai-workflow-inspector-width";

const workspaceEl = ref<HTMLElement | null>(null);
const layoutEl = ref<HTMLElement | null>(null);
const workflowCanvasRef = ref<InstanceType<typeof WorkflowCanvas> | null>(null);
const workflowInspectorRef = ref<InstanceType<typeof WorkflowInspector> | null>(
  null,
);
const sidebarWidth = ref(SIDEBAR_WIDTH_DEFAULT);
const runPanelHeight = ref(RUN_PANEL_HEIGHT_DEFAULT);
const runPanelSavedHeight = ref(RUN_PANEL_HEIGHT_DEFAULT);
const runPanelExpanded = ref(true);
const runPanelResizing = ref(false);
const inspectorWidth = ref(INSPECTOR_WIDTH_DEFAULT);
let stopRunPanelResize: (() => void) | null = null;
let stopSidebarResize: (() => void) | null = null;
let stopInspectorResize: (() => void) | null = null;

function clampSidebarWidth(width: number) {
  const layout = layoutEl.value;
  const layoutMax = layout
    ? layout.getBoundingClientRect().width - SIDEBAR_MAIN_MIN
    : SIDEBAR_WIDTH_MAX;
  return Math.min(
    SIDEBAR_WIDTH_MAX,
    layoutMax,
    Math.max(SIDEBAR_WIDTH_MIN, width),
  );
}

function loadSidebarWidth() {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
    if (Number.isFinite(parsed)) return clampSidebarWidth(parsed);
  } catch {
    /* ignore */
  }
  return SIDEBAR_WIDTH_DEFAULT;
}

async function loadAgentConfig() {
  if (!isIpcAvailable()) return;
  agentConfig.value = await bridge.agent.getConfig();
}

function persistSidebarWidth() {
  try {
    localStorage.setItem(
      SIDEBAR_WIDTH_STORAGE_KEY,
      String(Math.round(sidebarWidth.value)),
    );
  } catch {
    /* ignore */
  }
}

function clampInspectorWidth(width: number) {
  const layout = layoutEl.value;
  const layoutMax = layout
    ? layout.getBoundingClientRect().width -
      sidebarWidth.value -
      INSPECTOR_MAIN_MIN
    : INSPECTOR_WIDTH_MAX;
  return Math.min(
    INSPECTOR_WIDTH_MAX,
    layoutMax,
    Math.max(INSPECTOR_WIDTH_MIN, width),
  );
}

function loadInspectorWidth() {
  try {
    const raw = localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
    if (Number.isFinite(parsed)) return clampInspectorWidth(parsed);
  } catch {
    /* ignore */
  }
  return INSPECTOR_WIDTH_DEFAULT;
}

function persistInspectorWidth() {
  try {
    localStorage.setItem(
      INSPECTOR_WIDTH_STORAGE_KEY,
      String(Math.round(inspectorWidth.value)),
    );
  } catch {
    /* ignore */
  }
}

watch(runPanelExpanded, (expanded) => {
  if (expanded) {
    runPanelHeight.value = Math.max(
      RUN_PANEL_HEIGHT_MIN,
      runPanelSavedHeight.value,
    );
    return;
  }
  runPanelSavedHeight.value = runPanelHeight.value;
  runPanelHeight.value = RUN_PANEL_HEADER_HEIGHT;
});

const latestVersion = computed(
  () => versions.value[0] ?? workflow.value?.version ?? null,
);

const isViewingHistory = computed(() => {
  if (
    !workflow.value ||
    latestVersion.value == null ||
    viewingVersion.value == null
  )
    return false;
  return viewingVersion.value !== latestVersion.value;
});

const pendingDeleteName = computed(
  () =>
    workflows.value.find((item) => item.id === pendingDeleteId.value)?.name ??
    "",
);

const selectedNode = computed(() => {
  if (selectedNodeIds.value.length !== 1) return null;
  return (
    workflow.value?.nodes.find(
      (node) => node.id === selectedNodeIds.value[0],
    ) ?? null
  );
});

const selectedNodeId = computed(() => selectedNodeIds.value[0] ?? null);

const selectedEdge = computed(
  () =>
    workflow.value?.edges.find((edge) => edge.id === selectedEdgeId.value) ??
    null,
);

const connectedEdges = computed(() => {
  if (!workflow.value || !selectedNodeId.value) return [];
  const nodeId = selectedNodeId.value;
  return workflow.value.edges.filter(
    (edge) => edge.source === nodeId || edge.target === nodeId,
  );
});

const selectedNodeRunState = computed(() => {
  if (!lastRun.value || !selectedNodeId.value) return null;
  return lastRun.value.nodeStates[selectedNodeId.value] ?? null;
});

const liveRunNodeStates = computed(() => {
  if (!running.value && !lastRun.value) return null;
  return lastRun.value?.nodeStates ?? null;
});

async function loadList() {
  if (!isIpcAvailable()) return;
  workflows.value = await bridge.workflow.list();
}

function formatError(errorValue: unknown) {
  const message =
    errorValue instanceof Error ? errorValue.message : String(errorValue);
  return te(message) ? t(message) : message;
}

function createPendingRun(target: WorkflowDefinition): WorkflowRun {
  return {
    id: crypto.randomUUID(),
    workflowId: target.id,
    workflowVersion: target.version,
    status: "running",
    context: {},
    nodeStates: {},
    currentNodeIds: [],
    startedAt: new Date().toISOString(),
  };
}

async function loadVersions(id: string) {
  versions.value = await bridge.workflow.listVersions(id);
}

async function selectWorkflow(id: string) {
  error.value = "";
  workflow.value = await bridge.workflow.get(id);
  await loadVersions(id);
  viewingVersion.value = workflow.value?.version ?? null;
  selectedNodeIds.value = [];
  selectedEdgeId.value = null;
  lastRun.value = null;
}

async function selectVersion(version: number) {
  if (!workflow.value || !Number.isFinite(version)) return;
  error.value = "";
  try {
    if (latestVersion.value != null && version === latestVersion.value) {
      workflow.value = await bridge.workflow.get(workflow.value.id);
    } else {
      workflow.value = await bridge.workflow.getVersion(
        workflow.value.id,
        version,
      );
    }
    viewingVersion.value = version;
    selectedNodeIds.value = [];
    selectedEdgeId.value = null;
    lastRun.value = null;
  } catch (e) {
    error.value = formatError(e);
  }
}

async function backToLatest() {
  if (!workflow.value) return;
  await selectWorkflow(workflow.value.id);
}

function openCreateModal() {
  createName.value = t("workflow.defaultName");
  showCreateModal.value = true;
}

async function confirmCreateWorkflow() {
  const name = createName.value.trim() || t("workflow.defaultName");
  showCreateModal.value = false;
  try {
    const created = await bridge.workflow.create(name);
    await loadList();
    await selectWorkflow(created.id);
  } catch (e) {
    error.value = formatError(e);
  }
}

async function onSampleImported(id: string) {
  await loadList();
  await selectWorkflow(id);
}

/* ---------------------------------------------------------------- 分享动作 */

/**
 * 回读「这条工作流有没有分享过、秘钥是什么」。
 *
 * 秘钥由服务端生成、存在主进程的记账文件里（见 electron/workflow/online-share.ts），
 * 这里是渲染层唯一读它的地方。读失败**不报错**：读不到就等于「还没分享过」，
 * 弹窗照样能打开、点一下就能重新生成 —— 报一个用户无法处理的错误只会挡住主流程。
 */
async function refreshShareState() {
  const id = workflow.value?.id;
  shareKey.value = "";
  shareUpdatedAt.value = "";
  if (!id || !isIpcAvailable()) return;
  try {
    const record = await bridge.workflow.getShare(id);
    // 期间可能切了工作流：回来发现已经不是同一条了，就丢弃这次结果
    if (workflow.value?.id !== id) return;
    shareKey.value = record?.shareKey ?? "";
    shareUpdatedAt.value = record?.updatedAt ?? "";
  } catch {
    shareKey.value = "";
    shareUpdatedAt.value = "";
  }
}

/** 画布左上角「分享」→ 下拉里的一项。 */
async function openShareModal(mode: "send" | "receive") {
  shareMode.value = mode;
  shareError.value = "";
  shareCreated.value = false;
  receivedWorkflowId.value = "";
  receivedWorkflowName.value = "";
  shareModalOpen.value = true;
  if (mode === "send") await refreshShareState();
}

function closeShareModal() {
  shareModalOpen.value = false;
  shareError.value = "";
  shareCreated.value = false;
  receivedWorkflowId.value = "";
  receivedWorkflowName.value = "";
}

/**
 * 「分享给朋友」。
 *
 * 推上去的是**此刻画布上的完整工作流**（`workflow.value`，含尚未保存的节点位置与配置），
 * 而不是从磁盘回读的那一份 —— 用户刚挪完节点就点分享，收方看到的必须是他此刻看到的样子。
 * 主进程侧的取舍与此一致，见 electron/workflow/service.ts 的 shareWorkflow。
 *
 * 已分享过的走同一条线上记录（秘钥不变），`created` 区分这两种结果，交由弹窗说明。
 */
async function shareWorkflow() {
  if (!workflow.value || shareLoading.value) return;
  shareLoading.value = true;
  shareError.value = "";
  try {
    const result = await bridge.workflow.share(workflow.value);
    shareKey.value = result.shareKey;
    shareUpdatedAt.value = result.updatedAt;
    shareCreated.value = result.created;
    toast.show(
      result.created ? t("workflow.shareCreated") : t("workflow.shareUpdated"),
      "success",
    );
  } catch (e) {
    shareError.value = formatError(e);
  } finally {
    shareLoading.value = false;
  }
}

/**
 * 「重置秘钥」。
 *
 * 只换秘钥、不动内容（服务端只改 share_key 一列），所以已经发出去的旧秘钥当场失效、
 * 新秘钥能取到的还是同一份工作流。重置结果直接顶掉本地那把秘钥，不留痕迹 ——
 * 留着旧秘钥展示会让用户以为「两把都能用」。
 */
async function resetShareKey() {
  const id = workflow.value?.id;
  if (!id || shareResetting.value) return;
  shareResetting.value = true;
  shareError.value = "";
  try {
    const nextKey = await bridge.workflow.resetShareKey(id);
    shareKey.value = nextKey;
    shareUpdatedAt.value = new Date().toISOString();
    shareCreated.value = false;
    toast.show(t("workflow.shareResetDone"), "success");
  } catch (e) {
    shareError.value = formatError(e);
  } finally {
    shareResetting.value = false;
  }
}

/**
 * 「接收来自朋友的分享」。
 *
 * 主进程负责换 id、避免同名覆盖（见 electron/workflow/online-share.ts 的 receiveWorkflowShare）；
 * 这里拿到新工作流的 id 之后做两件事：刷新左侧列表（朋友那条要出现在列表里）与记住它，
 * 供弹窗里的「打开工作流」直接跳过去。
 *
 * **不自动跳转**：接收成功是用户明确要做的一件事，但「跳走」会把他正在看的工作流顶掉。
 * 由他在弹窗里点「打开工作流」再跳，是可控的一步。
 */
async function receiveShare(key: string) {
  if (shareLoading.value) return;
  shareLoading.value = true;
  shareError.value = "";
  try {
    const result = await bridge.workflow.receiveShare(key);
    receivedWorkflowId.value = result.workflowId;
    receivedWorkflowName.value = result.name;
    await loadList();
    toast.show(t("workflow.shareReceiveDone", { name: result.name }), "success");
  } catch (e) {
    shareError.value = formatError(e);
  } finally {
    shareLoading.value = false;
  }
}

/** 接收成功后再来一次：清掉成功态，回到空输入框。 */
function receiveShareAgain() {
  receivedWorkflowId.value = "";
  receivedWorkflowName.value = "";
  shareError.value = "";
}

/** 接收成功后「打开工作流」：切到选中的那条（默认就是刚收到的那条）。 */
async function openReceivedWorkflow(id: string) {
  if (!id) return;
  closeShareModal();
  await selectWorkflow(id);
}

async function duplicateWorkflow(id: string) {
  const source =
    workflows.value.find((item) => item.id === id) ??
    (workflow.value?.id === id ? workflow.value : null);
  const baseName = source?.name?.trim() || t("workflow.defaultName");
  try {
    const duplicated = await bridge.workflow.duplicate(
      id,
      t("workflow.copyName", { name: baseName }),
    );
    await loadList();
    await selectWorkflow(duplicated.id);
    toast.show(t("workflow.copied"), "success");
  } catch (e) {
    error.value = formatError(e);
  }
}

function requestDeleteWorkflow(id: string) {
  pendingDeleteId.value = id;
}

async function confirmDeleteWorkflow() {
  const id = pendingDeleteId.value;
  if (!id) return;
  pendingDeleteId.value = null;
  try {
    await bridge.workflow.delete(id);
    if (workflow.value?.id === id) workflow.value = null;
    await loadList();
  } catch (e) {
    error.value = formatError(e);
  }
}

async function saveWorkflow(bumpVersion = false) {
  if (!workflow.value) return;
  if (isViewingHistory.value && !bumpVersion) return;
  saving.value = true;
  savingMode.value = bumpVersion ? "version" : "save";
  error.value = "";

  await sleep(200); // small delay to allow spinner to show
  try {
    workflow.value = await bridge.workflow.save(workflow.value, bumpVersion);
    savedWorkflowName.value = workflow.value.name;
    savedWorkflowDescription.value = workflow.value.description;
    await loadVersions(workflow.value.id);
    viewingVersion.value = workflow.value.version;
    toast.show(
      bumpVersion ? t("workflow.savedNewVersion") : t("workflow.saved"),
    );
    await loadList();
  } catch (e) {
    error.value = formatError(e);
  } finally {
    saving.value = false;
    savingMode.value = null;
  }
}

async function commitWorkflowName() {
  if (!workflow.value || saving.value) return;

  const trimmed = workflow.value.name.trim();
  const fallback = savedWorkflowName.value || t("workflow.defaultName");

  if (!trimmed) {
    workflow.value.name = fallback;
    return;
  }

  workflow.value.name = trimmed;
  if (isViewingHistory.value) return;
  if (trimmed === savedWorkflowName.value) return;

  saving.value = true;
  error.value = "";
  try {
    workflow.value = await bridge.workflow.save(workflow.value, false);
    savedWorkflowName.value = workflow.value.name;
    savedWorkflowDescription.value = workflow.value.description;
    await loadList();
  } catch (e) {
    workflow.value.name = savedWorkflowName.value;
    error.value = formatError(e);
  } finally {
    saving.value = false;
  }
}

async function commitWorkflowDescription() {
  if (!workflow.value || saving.value || isViewingHistory.value) return;
  if (workflow.value.description === savedWorkflowDescription.value) return;

  const previousDescription = savedWorkflowDescription.value;
  saving.value = true;
  error.value = "";
  try {
    workflow.value = await bridge.workflow.save(workflow.value, false);
    savedWorkflowName.value = workflow.value.name;
    savedWorkflowDescription.value = workflow.value.description;
    await loadList();
  } catch (e) {
    workflow.value.description = previousDescription;
    error.value = formatError(e);
  } finally {
    saving.value = false;
  }
}

function handleWorkflowNameCompositionStart() {
  imeComposing.value = true;
}

function handleWorkflowNameCompositionEnd() {
  imeComposing.value = false;
  if (pendingNameBlurCommit.value) {
    pendingNameBlurCommit.value = false;
    void commitWorkflowName();
  }
}

function handleWorkflowNameBlur() {
  if (imeComposing.value) {
    pendingNameBlurCommit.value = true;
    return;
  }
  void commitWorkflowName();
}

function handleWorkflowNameEnterKeydown(event: KeyboardEvent) {
  if (imeComposing.value || event.isComposing || event.keyCode === 229) return;
  (event.target as HTMLInputElement).blur();
}

async function runWorkflow() {
  if (!workflow.value) return;

  try {
    // 仅做一次运行参数格式校验；实际入参由主进程合并引用方追加的参数
    parseWorkflowRunInput(workflow.value);
  } catch (e) {
    error.value = formatError(e);
    return;
  }

  running.value = true;
  error.value = "";
  activeRunningLabel.value = "";
  const shouldRevealRunPanel = !lastRun.value || !runPanelExpanded.value;
  lastRun.value = createPendingRun(workflow.value);
  if (shouldRevealRunPanel) {
    revealRunPanel();
  }

  unsubscribeRunProgress?.();
  unsubscribeRunProgress = bridge.workflow.onRunProgress((progress) => {
    if (progress.run.workflowId !== workflow.value?.id) return;
    lastRun.value = progress.run;
    activeRunningLabel.value = progress.activeNodeLabel;
  });

  try {
    lastRun.value = await bridge.workflow.run(workflow.value, {});
    activeRunningLabel.value = "";
    if (lastRun.value.status === "cancelled") {
      toast.show(t("workflow.runCancelled"), "info");
    } else {
      toast.show(
        t("workflow.runCompleted", {
          status: formatRunStatus(lastRun.value.status),
        }),
      );
    }
  } catch (e) {
    error.value = formatError(e);
  } finally {
    unsubscribeRunProgress?.();
    unsubscribeRunProgress = null;
    running.value = false;
  }
}

function formatRunStatus(status: string) {
  const key = `workflow.runStatus.${status}`;
  return te(key) ? t(key) : status;
}

async function abortWorkflowRun() {
  if (!running.value || !lastRun.value) return;
  try {
    await bridge.workflow.abortRun(lastRun.value.id);
  } catch (e) {
    error.value = formatError(e);
  }
}

function revealRunPanel() {
  runPanelExpanded.value = true;
  nextTick(() => {
    const workspace = workspaceEl.value;
    if (!workspace) return;
    const maxHeight =
      workspace.getBoundingClientRect().height - RUN_PANEL_CANVAS_MIN;
    runPanelHeight.value = Math.min(
      Math.max(
        RUN_PANEL_HEIGHT_MIN,
        runPanelSavedHeight.value || RUN_PANEL_HEIGHT_DEFAULT,
      ),
      maxHeight,
    );
  });
}

function updateSelectedNode(
  patch: Partial<WorkflowDefinition["nodes"][number]>,
) {
  if (!workflow.value || selectedNodeIds.value.length !== 1) return;
  const nodeId = selectedNodeIds.value[0];
  const index = workflow.value.nodes.findIndex((node) => node.id === nodeId);
  if (index === -1) return;
  workflow.value.nodes[index] = {
    ...workflow.value.nodes[index],
    ...patch,
    data: patch.data ?? workflow.value.nodes[index].data,
  };

  const updated = workflow.value.nodes[index];
  if (
    updated.type === "parallel" &&
    patch.data &&
    "branchCount" in patch.data
  ) {
    const allowed = new Set(getParallelOutputHandles(updated.data.branchCount));
    workflow.value.edges = workflow.value.edges.filter((edge) => {
      if (edge.source !== updated.id || !edge.sourceHandle) return true;
      return allowed.has(edge.sourceHandle);
    });
  }
}

function onWorkflowNodeSelect(nodeId: string) {
  if (
    selectedNodeIds.value.length !== 1 ||
    selectedNodeIds.value[0] !== nodeId
  ) {
    return;
  }
  const node = workflow.value?.nodes.find((item) => item.id === nodeId);
  if (!node || !["agent", "tool", "condition"].includes(node.type)) return;
  void nextTick(() => workflowInspectorRef.value?.validatePrimaryField());
}

function deleteSelectedNodes() {
  workflowCanvasRef.value?.removeSelectedNodes();
  nextTick(() => workflowCanvasRef.value?.focusCanvas());
}

function deleteSelectedNode() {
  deleteSelectedNodes();
}

function deleteEdge(edgeId: string) {
  workflowCanvasRef.value?.removeEdge(edgeId);
  nextTick(() => workflowCanvasRef.value?.focusCanvas());
}

function selectEdge(edgeId: string) {
  selectedEdgeId.value = edgeId;
  selectedNodeIds.value = [];
}

function onWorkflowKeyDown(event: KeyboardEvent) {
  if (!workflow.value) return;
  const target = event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  ) {
    return;
  }

  if (event.key !== "Delete" && event.key !== "Backspace") return;

  if (selectedEdgeId.value) {
    event.preventDefault();
    deleteEdge(selectedEdgeId.value);
    return;
  }

  if (selectedNodeIds.value.length) {
    const hasDeletable = selectedNodeIds.value.some((id) => {
      const node = workflow.value!.nodes.find((item) => item.id === id);
      return node && node.type !== "start" && node.type !== "end";
    });
    if (hasDeletable) {
      event.preventDefault();
      deleteSelectedNodes();
    }
  }
}

function openTemplateModal() {
  if (!selectedNode.value) return;
  templateName.value = selectedNode.value.label;
  showTemplateModal.value = true;
}

async function confirmSaveNodeTemplate() {
  if (!selectedNode.value) return;
  const name = templateName.value.trim();
  if (!name) return;
  showTemplateModal.value = false;
  const now = new Date().toISOString();
  try {
    await bridge.workflow.saveNodeTemplate({
      id: crypto.randomUUID(),
      type: selectedNode.value.type,
      name,
      description: selectedNode.value.label,
      version: 1,
      defaultData: { ...selectedNode.value.data },
      createdAt: now,
      updatedAt: now,
    });
    toast.show(t("workflow.templateSaved"));
  } catch (e) {
    error.value = formatError(e);
  }
}

function startRunPanelResize(event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  stopRunPanelResize?.();
  runPanelResizing.value = true;

  const startY = event.clientY;
  const startHeight = runPanelHeight.value;

  function onMove(moveEvent: MouseEvent) {
    const workspace = workspaceEl.value;
    if (!workspace) return;
    const maxHeight =
      workspace.getBoundingClientRect().height - RUN_PANEL_CANVAS_MIN;
    const next = startHeight + (startY - moveEvent.clientY);
    runPanelHeight.value = Math.min(
      maxHeight,
      Math.max(RUN_PANEL_HEIGHT_MIN, next),
    );
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    runPanelResizing.value = false;
    stopRunPanelResize = null;
  }

  function onUp() {
    if (runPanelExpanded.value) {
      runPanelSavedHeight.value = runPanelHeight.value;
    }
    cleanup();
  }

  document.body.style.cursor = "row-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopRunPanelResize = cleanup;
}

function startSidebarResize(event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  stopSidebarResize?.();

  const startX = event.clientX;
  const startWidth = sidebarWidth.value;

  function onMove(moveEvent: MouseEvent) {
    const next = startWidth + (moveEvent.clientX - startX);
    sidebarWidth.value = clampSidebarWidth(next);
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    stopSidebarResize = null;
  }

  function onUp() {
    persistSidebarWidth();
    cleanup();
  }

  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopSidebarResize = cleanup;
}

function startInspectorResize(event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  stopInspectorResize?.();

  const startX = event.clientX;
  const startWidth = inspectorWidth.value;

  function onMove(moveEvent: MouseEvent) {
    const next = startWidth + (startX - moveEvent.clientX);
    inspectorWidth.value = clampInspectorWidth(next);
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    stopInspectorResize = null;
  }

  function onUp() {
    persistInspectorWidth();
    cleanup();
  }

  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopInspectorResize = cleanup;
}

onMounted(async () => {
  window.addEventListener("keydown", onWorkflowKeyDown);
  if (isIpcAvailable()) {
    await loadAgentConfig();
    await loadList();
    if (workflows.value[0]) await selectWorkflow(workflows.value[0].id);
    /**
     * AI 工具（create/update/delete_workflow）在主进程直接改盘，绕过了画布。
     * 这里只重读列表，不动 `workflow.value`：用户可能正在画布上改东西，
     * 替他把当前工作流换掉等于偷偷丢掉那些未保存的改动。
     */
    unsubscribeLibraryChanged = bridge.workflow.onLibraryChanged(() => {
      void loadList();
    });
  }
  await nextTick();
  sidebarWidth.value = clampSidebarWidth(loadSidebarWidth());
  inspectorWidth.value = clampInspectorWidth(loadInspectorWidth());
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onWorkflowKeyDown);
  unsubscribeRunProgress?.();
  unsubscribeLibraryChanged?.();
  stopRunPanelResize?.();
  stopSidebarResize?.();
  stopInspectorResize?.();
});
</script>

<template>
  <div ref="layoutEl" class="workflow-layout">
    <FloatingTooltip :tooltip="runTooltip" />
    <div class="workflow-sidebar-wrap" :style="{ width: `${sidebarWidth}px` }">
      <WorkflowSidebar
        :workflows="workflows"
        :active-id="workflow?.id ?? null"
        :sample-workflows-enabled="hasConfiguredAgentModel"
        @select="selectWorkflow"
        @create="openCreateModal"
        @copy="duplicateWorkflow"
        @delete="requestDeleteWorkflow"
        @imported="onSampleImported"
      />
    </div>

    <div
      class="workflow-sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      :aria-valuenow="sidebarWidth"
      @mousedown="startSidebarResize"
    />

    <section class="workflow-main">
      <header v-if="workflow" class="workflow-toolbar">
        <div class="workflow-toolbar-title">
          <input
            v-model="workflow.name"
            class="workflow-name-input"
            type="text"
            @compositionstart="handleWorkflowNameCompositionStart"
            @compositionend="handleWorkflowNameCompositionEnd"
            @blur="handleWorkflowNameBlur"
            @keydown.enter="handleWorkflowNameEnterKeydown"
          />
          <textarea
            v-model="workflow.description"
            class="workflow-description-input"
            :placeholder="t('workflow.descriptionPlaceholder')"
            :aria-label="t('workflow.descriptionLabel')"
            :disabled="isViewingHistory"
            rows="1"
            @blur="commitWorkflowDescription"
          />
          <WorkflowVersionPicker
            v-if="versions.length"
            :versions="versions"
            :latest-version="latestVersion"
            :value="viewingVersion ?? workflow.version"
            @select="selectVersion"
          />
          <span v-else class="workflow-version">v{{ workflow.version }}</span>
        </div>
        <div class="workflow-toolbar-actions">
          <button
            type="button"
            class="workflow-save-btn"
            :disabled="saving || isViewingHistory"
            :aria-busy="savingMode === 'save'"
            @click="saveWorkflow(false)"
          >
            <span
              v-if="savingMode === 'save'"
              class="workflow-btn-spinner"
              aria-hidden="true"
            />
            <span v-else>{{ t("common.save") }}</span>
          </button>
          <button
            type="button"
            class="workflow-save-btn workflow-save-version-btn"
            :disabled="saving"
            :aria-busy="savingMode === 'version'"
            @click="saveWorkflow(true)"
          >
            <span
              v-if="savingMode === 'version'"
              class="workflow-btn-spinner"
              aria-hidden="true"
            />
            <span v-else>{{ t("workflow.saveVersion") }}</span>
          </button>
          <button
            type="button"
            class="btn-primary"
            :disabled="running"
            @click="runWorkflow"
            @mouseenter="showRunTooltip($event, t('workflow.runHint'))"
            @mouseleave="hideRunTooltip"
          >
            {{ running ? t("common.loading") : t("workflow.run") }}
          </button>
          <button
            v-if="running"
            type="button"
            class="btn-abort-run"
            @click="abortWorkflowRun"
          >
            {{ t("workflow.abortRun") }}
          </button>
        </div>
      </header>

      <div v-if="error" class="workflow-banner error">{{ error }}</div>

      <div v-if="isViewingHistory" class="workflow-banner history">
        <span>{{
          t("workflow.viewingHistory", { version: viewingVersion })
        }}</span>
        <button type="button" class="history-back-btn" @click="backToLatest">
          {{ t("workflow.backToLatest") }}
        </button>
      </div>

      <div v-if="workflow" ref="workspaceEl" class="workflow-workspace">
        <div class="workflow-canvas-wrap">
          <WorkflowCanvas
            ref="workflowCanvasRef"
            v-model:nodes="workflow.nodes"
            v-model:edges="workflow.edges"
            v-model:selected-node-ids="selectedNodeIds"
            v-model:selected-edge-id="selectedEdgeId"
            :center-trigger="`${workflow.id}:${viewingVersion ?? workflow.version}`"
            :run-node-states="liveRunNodeStates"
            :agent-node-enabled="hasConfiguredAgentModel"
            @node-select="onWorkflowNodeSelect"
            @share="openShareModal"
          />
        </div>

        <template v-if="(running || lastRun) && lastRun">
          <div
            v-if="runPanelExpanded"
            class="workflow-run-resizer"
            :class="{ resizing: runPanelResizing }"
            role="separator"
            aria-orientation="horizontal"
            :aria-valuenow="runPanelHeight"
            @mousedown="startRunPanelResize"
          />
          <div
            class="workflow-run-wrap"
            :class="{ collapsed: !runPanelExpanded, resizing: runPanelResizing }"
            :style="{ height: `${runPanelHeight}px` }"
          >
            <WorkflowRunPanel
              v-model:expanded="runPanelExpanded"
              :run="lastRun"
              :nodes="workflow.nodes"
              :edges="workflow.edges"
              :running="running"
              :active-node-label="activeRunningLabel"
            />
          </div>
        </template>
      </div>

      <div v-else class="workflow-placeholder">
        {{ t("workflow.placeholder") }}
      </div>
    </section>

    <div
      class="workflow-inspector-resizer"
      role="separator"
      aria-orientation="vertical"
      :aria-valuenow="inspectorWidth"
      @mousedown="startInspectorResize"
    />

    <div
      class="workflow-inspector-wrap"
      :style="{ width: `${inspectorWidth}px` }"
    >
      <WorkflowInspector
        ref="workflowInspectorRef"
        :node="selectedNode"
        :current-workflow-id="workflow?.id"
        :multi-select-count="
          selectedNodeIds.length > 1 ? selectedNodeIds.length : 0
        "
        :selected-edge="selectedEdge"
        :connected-edges="connectedEdges"
        :workflow-edges="workflow?.edges ?? []"
        :nodes="workflow?.nodes ?? []"
        :node-run-state="selectedNodeRunState"
        :node-run-states="liveRunNodeStates"
        @update="updateSelectedNode"
        @delete="deleteSelectedNode"
        @delete-edge="deleteEdge"
        @select-edge="selectEdge"
        @save-template="openTemplateModal"
      />
    </div>

    <WorkflowConfirmModals
      :show-create="showCreateModal"
      :create-name="createName"
      :pending-delete-id="pendingDeleteId"
      :pending-delete-name="pendingDeleteName"
      :show-template="showTemplateModal"
      :template-name="templateName"
      @update:create-name="createName = $event"
      @update:template-name="templateName = $event"
      @cancel-create="showCreateModal = false"
      @confirm-create="confirmCreateWorkflow"
      @cancel-delete="pendingDeleteId = null"
      @confirm-delete="confirmDeleteWorkflow"
      @cancel-template="showTemplateModal = false"
      @confirm-template="confirmSaveNodeTemplate"
    />

    <!--
      「分享」弹窗（分享给朋友 / 接收来自朋友的分享）。
      放在列表与画布的同一个层级：它要拿到「此刻画布上的完整工作流」和「本机工作流列表」，
      这两样都在本组件手上，弹窗只负责展示与收集输入（见 WorkflowShareModal）。
    -->
    <WorkflowShareModal
      :open="shareModalOpen"
      :mode="shareMode"
      :loading="shareLoading"
      :share-key="shareKey"
      :updated-at="shareUpdatedAt"
      :created="shareCreated"
      :error="shareError"
      :resetting="shareResetting"
      :received-workflow-id="receivedWorkflowId"
      :received-name="receivedWorkflowName"
      :workflows="workflows"
      @close="closeShareModal"
      @send="shareWorkflow"
      @reset="resetShareKey"
      @receive="receiveShare"
      @receive-again="receiveShareAgain"
      @open-workflow="openReceivedWorkflow"
    />
  </div>
</template>

<style scoped>
.workflow-layout {
  display: flex;
  height: 100%;
  min-height: 0;
  /* 全出血：与 Agent 主面板一致，去掉外层卡片描边/圆角/投影 */
  border: none;
  border-radius: 0;
  overflow: hidden;
  background: var(--surface);
  box-shadow: none;
}

.workflow-sidebar-wrap {
  flex-shrink: 0;
  min-width: 0;
  min-height: 0;
}

.workflow-sidebar-wrap :deep(.workflow-sidebar) {
  width: 100%;
  height: 100%;
}

.workflow-sidebar-resizer {
  flex-shrink: 0;
  width: 5px;
  margin-left: -5px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  position: relative;
  z-index: 4;
}

.workflow-sidebar-resizer::after {
  content: "";
  position: absolute;
  right: 1px;
  width: 2px;
  height: 100%;
  border-radius: 999px;
  background: transparent;
  transition:
    background 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.16s var(--ease-out);
}

.workflow-sidebar-resizer:hover::after,
.workflow-sidebar-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
  transform: scaleY(1);
}

.workflow-main {
  flex: 1;
  min-width: 580px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  container-type: inline-size;
}

.workflow-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.65rem 0.85rem;
  border-bottom: 1px solid var(--border);
  background: var(--bg-base);
}

.workflow-toolbar-title {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.workflow-name-input {
  width: 13.5rem;
  min-width: 9rem;
  flex: 0 0 auto;
  padding: 0.35rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: var(--text-md);
  font-weight: 600;
  background: var(--surface);
}

.workflow-description-input {
  flex: 1 1 28rem;
  min-width: 9rem;
  height: 2.15rem;
  min-height: 2.15rem;
  max-height: 5.5rem;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  resize: vertical;
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.35;
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
}

.workflow-description-input:focus {
  border-color: rgba(184, 149, 106, 0.5);
  background: var(--surface-raised);
  box-shadow: 0 0 0 2px var(--primary-light);
}

.workflow-description-input:disabled {
  opacity: 0.7;
  cursor: not-allowed;
  resize: none;
}

@container (max-width: 48rem) {
  .workflow-description-input {
    display: none;
  }
}

.workflow-version {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.75rem;
  height: 1.25rem;
  padding: 0 0.4rem;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: var(--primary-hover);
  background: var(--primary-light);
  border: 1px solid var(--primary-ring);
}

.workflow-toolbar-actions {
  display: flex;
  gap: 0.45rem;
  flex-shrink: 0;
}

.workflow-save-btn {
  min-width: 4.2rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.workflow-save-version-btn {
  min-width: 6.2rem;
}

.workflow-btn-spinner {
  width: 1rem;
  height: 1rem;
  border-radius: 999px;
  border: 2px solid rgba(133, 124, 114, 0.28);
  border-top-color: var(--primary-hover);
  animation: workflow-btn-spin 0.72s linear infinite;
}

@keyframes workflow-btn-spin {
  to {
    transform: rotate(360deg);
  }
}

.btn-abort-run {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.35);
  background: var(--danger-light);
  box-shadow: none;
}

.btn-abort-run:hover {
  color: var(--danger-hover);
  border-color: rgba(199, 91, 91, 0.5);
  background: rgba(199, 91, 91, 0.18);
}

.workflow-banner {
  margin: 0.5rem 0.85rem 0;
  padding: 0.5rem 0.65rem;
  border-radius: 8px;
  font-size: var(--text-sm);
}

.workflow-banner.error {
  background: var(--danger-light);
  color: var(--danger);
}

.workflow-banner.history {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-secondary);
}

.history-back-btn {
  flex-shrink: 0;
  padding: 0.25rem 0.55rem;
  font-size: var(--text-xs);
  box-shadow: none;
}

.workflow-workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.workflow-canvas-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.workflow-run-resizer {
  flex-shrink: 0;
  height: 5px;
  cursor: row-resize;
  touch-action: none;
  background: transparent;
  margin-bottom: -5px;
  position: relative;
  z-index: 3;
}

.workflow-run-resizer::after {
  content: "";
  position: absolute;
  width: 100%;
  /* left: 0.85rem; */
  /* right: 0.85rem; */
  /* top: 2px; */
  height: 2px;
  border-radius: 999px;
  background: transparent;
  /* transform: scaleX(0.985); */
  transition:
    background 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.16s var(--ease-out);
}

.workflow-run-resizer:hover::after,
.workflow-run-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
  /* box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.13), 0 0 14px rgba(184, 149, 106, 0.2); */
  transform: scaleX(1);
}

.workflow-run-wrap {
  flex-shrink: 0;
  min-height: 3rem;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border);
  transition:
    height 0.34s var(--ease-out),
    box-shadow 0.24s var(--ease-out),
    border-color 0.24s var(--ease-out);
  will-change: height;
}

.workflow-run-wrap.collapsed {
  overflow: hidden;
  border-top-color: rgba(158, 142, 122, 0.16);
}

.workflow-run-wrap.resizing {
  transition: none;
}

.workflow-placeholder {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
}

.workflow-inspector-resizer {
  flex-shrink: 0;
  width: 5px;
  margin-right: -5px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  position: relative;
  z-index: 2;
}

.workflow-inspector-resizer::after {
  content: "";
  position: absolute;
  /* top: 0.85rem;
  bottom: 0.85rem;
  left: 2px; */
  width: 2px;
  height: 100%;
  border-radius: 999px;
  background: transparent;
  /* transform: scaleY(0.985); */
  transition:
    background 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.16s var(--ease-out);
}

.workflow-inspector-resizer:hover::after,
.workflow-inspector-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
  /* box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.13), 0 0 14px rgba(184, 149, 106, 0.2); */
  transform: scaleY(1);
}

.workflow-inspector-wrap {
  flex-shrink: 0;
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--border);
}
</style>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import type { AgentSessionMeta, WorkspaceProject } from "@shared/agents/types";
import type {
  ScheduledTask,
  ScheduledTaskActionType,
  ScheduledTaskDraft,
} from "@shared/scheduled-tasks/types";
import type { WorkflowDefinition, WorkflowMeta } from "@shared/workflow/types";
import {
  buildWorkflowCallerInputSample,
  parseRunInputJson,
} from "@shared/workflow/run-input";
import {
  SCHEDULED_TASK_SESSION_NAME_PREFIX,
  stripScheduledTaskSessionNamePrefix,
} from "@shared/scheduled-tasks/constants";
import { translateSessionTitle } from "@/i18n/utils/translate";

const LEGACY_STORAGE_KEY = "8-forge-ai-scheduled-tasks";

const i18n = useI18n({ useScope: "global" });
const { t, locale } = i18n;

const loading = ref(false);
const tasks = ref<ScheduledTask[]>([]);
const projects = ref<WorkspaceProject[]>([]);
const workflows = ref<WorkflowMeta[]>([]);
const editorOpen = ref(false);
const editingTaskId = ref("");
const editorError = ref("");
const deleteTarget = ref<ScheduledTask | null>(null);
const openActionMenuTaskId = ref("");
const workflowSelectRoot = ref<HTMLElement | null>(null);
const workflowDropdownOpen = ref(false);
const workflowSearch = ref("");
const projectSelectRoot = ref<HTMLElement | null>(null);
const projectDropdownOpen = ref(false);
const projectSearch = ref("");
const sessionSelectRoot = ref<HTMLElement | null>(null);
const sessionDropdownOpen = ref(false);
const sessionSearch = ref("");
const sessionOptions = ref<AgentSessionMeta[]>([]);
const sessionOptionsLoading = ref(false);
const scheduleQuickActionsExpanded = ref(false);
type ShellPayloadMode = "script" | "manual";
const shellPayloadMode = ref<ShellPayloadMode>("script");
const shellScriptPath = ref("");
const shellManualCommand = ref("");
let stopChangedListener: (() => void) | null = null;

const draft = reactive<ScheduledTaskDraft>({
  name: "",
  schedule: "",
  description: "",
  enabled: false,
  notifyOnRun: true,
  actionType: "shell",
  actionPayload: "",
  targetProjectId: "",
  agentPromptSessionMode: "new",
  agentPromptSessionId: "",
  workflowId: "",
  workflowInput: "",
  workingDirectory: "",
});

const sortedTasks = computed(() =>
  [...tasks.value].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
);

const projectOptions = computed(() =>
  [...projects.value].sort((a, b) => a.name.localeCompare(b.name)),
);

const workflowOptions = computed(() =>
  [...workflows.value].sort((a, b) => a.name.localeCompare(b.name)),
);

const selectedWorkflow = computed(() =>
  workflowOptions.value.find((workflow) => workflow.id === draft.workflowId) ?? null,
);

/** 被引用工作流的完整定义（运行参数在开始节点上，列表接口拿不到） */
const workflowDetail = ref<WorkflowDefinition | null>(null);
const workflowInputEnabled = ref(false);
const workflowInputError = ref("");
/**
 * 「该任务执行时会向工作流“开始节点”传入如下参数」的实时预览。
 *
 * 只回显上面编辑框里用户当前填写的内容（格式化后），因此预览与输入始终完全一致，
 * 不会额外掺入开始节点自己声明、但本次没有填写的字段。
 *
 * - 编辑框 JSON 还没写完整时不做预览，避免打字过程预览反复闪；
 * - 输入为空时不展示这一块。
 */
const workflowInputPreview = computed(() => {
  const raw = draft.workflowInput?.trim() ?? "";
  if (!raw) return "";

  try {
    return JSON.stringify(parseRunInputJson(raw), null, 2);
  } catch {
    return "";
  }
});

async function loadWorkflowDetail(workflowId: string) {
  if (!workflowId) {
    workflowDetail.value = null;
    return;
  }
  try {
    const workflow = await bridge.workflow.get(workflowId);
    if (draft.workflowId !== workflowId) return;
    workflowDetail.value = workflow ?? null;
  } catch {
    workflowDetail.value = null;
  }
}

/** 记下自动填充的示例，便于工作流详情稍后返回时同步刷新 */
const workflowInputAutoSample = ref("");
function applyWorkflowInputSample() {
  const sample = buildWorkflowCallerInputSample(workflowDetail.value);
  draft.workflowInput = sample;
  workflowInputAutoSample.value = sample;
}
/** 用户还没改过的自动示例（或空内容）时才允许被新示例覆盖 */
function canRefreshWorkflowInputSample() {
  const current = (draft.workflowInput ?? "").trim();
  if (!current) return true;
  return current === workflowInputAutoSample.value.trim();
}

function toggleWorkflowInput(enabled: boolean) {
  workflowInputEnabled.value = enabled;
  workflowInputError.value = "";
  if (!enabled) {
    draft.workflowInput = "";
    workflowInputAutoSample.value = "";
    return;
  }
  if (draft.workflowInput?.trim()) return;
  applyWorkflowInputSample();
}

/**
 * 工作流详情是异步拉的：「先勾选、后返回」时要用真实声明的字段名刷新示例。
 * 只在用户还没动过编辑框时刷新，避免覆盖用户已填内容。
 */
watch(workflowDetail, (detail) => {
  if (!workflowInputEnabled.value) return;
  if (!canRefreshWorkflowInputSample()) return;
  const sample = buildWorkflowCallerInputSample(detail);
  draft.workflowInput = sample;
  workflowInputAutoSample.value = sample;
});

function validateWorkflowInput(): string {
  const raw = draft.workflowInput?.trim() ?? "";
  if (!raw) return "";
  try {
    parseRunInputJson(raw);
    return "";
  } catch {
    return t("agent.scheduledTaskWorkflowInputInvalid");
  }
}

const selectedProject = computed(() =>
  projectOptions.value.find((project) => project.id === draft.targetProjectId) ?? null,
);

/** Agent Prompt：是否「追加到现有会话」 */
const agentPromptAppendToExisting = computed(
  () => draft.agentPromptSessionMode === "existing",
);

const selectedSession = computed(
  () =>
    sessionOptions.value.find((session) => session.id === draft.agentPromptSessionId) ??
    null,
);

const filteredSessionOptions = computed(() => {
  const keyword = sessionSearch.value.trim().toLowerCase();
  if (!keyword) return sessionOptions.value;
  return sessionOptions.value.filter((session) =>
    sessionDisplayTitle(session).toLowerCase().includes(keyword),
  );
});

/** 会话默认标题是 i18n key（如 agent.newChat），需要按当前语言展示 */
function sessionDisplayTitle(session: AgentSessionMeta) {
  return translateSessionTitle(i18n, session.title);
}

/** 会话下拉框触发按钮上展示的文案 */
const selectedSessionLabel = computed(() => {
  if (!draft.agentPromptSessionId) return "";
  if (selectedSession.value) return sessionDisplayTitle(selectedSession.value);
  if (sessionOptionsLoading.value) return t("common.loading");
  return t("agent.scheduledTaskTargetSessionMissing");
});

function setAgentPromptSessionMode(mode: "new" | "existing") {
  draft.agentPromptSessionMode = mode;
  editorError.value = "";
  if (mode === "new") {
    // 只收起下拉，保留已选会话：切回「追加到现有会话」时不必重新挑一遍。
    closeSessionDropdown();
    return;
  }
  void loadSessionOptions();
}

async function loadSessionOptions() {
  const projectId = draft.targetProjectId?.trim();
  if (!projectId) {
    sessionOptions.value = [];
    return;
  }
  sessionOptionsLoading.value = true;
  try {
    const list = await bridge.agent.listSessions(projectId);
    // 期间可能切换了目标项目，旧结果直接丢弃。
    if (draft.targetProjectId?.trim() !== projectId) return;
    sessionOptions.value = Array.isArray(list) ? list : [];
  } catch (errorValue) {
    console.warn("[scheduled-tasks] load sessions failed:", errorValue);
    if (draft.targetProjectId?.trim() === projectId) sessionOptions.value = [];
  } finally {
    sessionOptionsLoading.value = false;
  }
}

function closeSessionDropdown() {
  sessionDropdownOpen.value = false;
  sessionSearch.value = "";
}

function openSessionDropdown() {
  closeProjectDropdown();
  closeWorkflowDropdown();
  sessionDropdownOpen.value = true;
  sessionSearch.value = "";
  if (!sessionOptions.value.length) void loadSessionOptions();
}

function toggleSessionDropdown() {
  if (sessionDropdownOpen.value) {
    closeSessionDropdown();
    return;
  }
  openSessionDropdown();
}

function handleSessionSearchFocus() {
  sessionDropdownOpen.value = true;
}

function selectSession(sessionId: string) {
  draft.agentPromptSessionId = sessionId;
  sessionDropdownOpen.value = false;
  sessionSearch.value = "";
  editorError.value = "";
}

function formatSessionOptionMeta(session: AgentSessionMeta) {
  return `${t("agent.scheduledTaskTargetSessionMessages", {
    count: session.messageCount,
  })} · ${formatDate(session.updatedAt)}`;
}

const scheduleQuickActionRows = [
  [
    { label: "每秒钟", value: "* * * * * *" },
    { label: "每5秒钟", value: "*/5 * * * * *" },
    { label: "每分钟", value: "* * * * *" },
    { label: "每5分钟", value: "*/5 * * * *" },
    { label: "每10分钟", value: "*/10 * * * *" },
    { label: "每15分钟", value: "*/15 * * * *" },
    { label: "每30分钟", value: "*/30 * * * *" },
    { label: "每小时", value: "0 * * * *" },
    { label: "每2小时", value: "0 */2 * * *" },
    { label: "每6小时", value: "0 */6 * * *" },
    { label: "每天零点", value: "0 0 * * *" },
    { label: "每天8点", value: "0 8 * * *" },
  ],
  [
    { label: "每天9:30", value: "30 9 * * *" },
    { label: "每天中午", value: "0 12 * * *" },
    { label: "每天18点", value: "0 18 * * *" },
    { label: "每天23点", value: "0 23 * * *" },
    { label: "工作日9点", value: "0 9 * * 1-5" },
    { label: "工作日18点", value: "0 18 * * 1-5" },
    { label: "每周一9点", value: "0 9 * * 1" },
    { label: "每周五18点", value: "0 18 * * 5" },
  ],
  [
    { label: "每周六10点", value: "0 10 * * 6" },
    { label: "每月1号", value: "0 9 1 * *" },
    { label: "每月15号", value: "0 9 15 * *" },
    { label: "每季度首日", value: "0 9 1 1,4,7,10 *" },
    { label: "每年元旦", value: "0 9 1 1 *" },
  ],
] as const;

const visibleScheduleQuickActionRows = computed(() =>
  scheduleQuickActionsExpanded.value ? scheduleQuickActionRows : scheduleQuickActionRows.slice(0, 1),
);

const filteredWorkflowOptions = computed(() => {
  const keyword = workflowSearch.value.trim().toLowerCase();
  if (!keyword) return workflowOptions.value;
  return workflowOptions.value.filter((workflow) => {
    const haystack = [workflow.name, workflow.version, workflow.description ?? ""]
      .join(" ")
      .toLowerCase();
    return haystack.includes(keyword);
  });
});

const filteredProjectOptions = computed(() => {
  const keyword = projectSearch.value.trim().toLowerCase();
  if (!keyword) return projectOptions.value;
  return projectOptions.value.filter((project) => {
    const haystack = [project.name, project.rootPath, project.description ?? ""]
      .join(" ")
      .toLowerCase();
    return haystack.includes(keyword);
  });
});

type ScheduledTaskActionOption = {
  value: ScheduledTaskActionType;
  label: string;
  hint: string;
  badge: string;
  tone: "shell" | "url" | "push" | "workflow" | "agent";
};

const actionTypeOptions = computed<ScheduledTaskActionOption[]>(() => [
  {
    value: "shell",
    label: t("agent.scheduledTaskActionShell"),
    hint: t("agent.scheduledTaskActionPayloadHint_shell"),
    badge: "⌘",
    tone: "shell",
  },
  {
    value: "openUrl",
    label: t("agent.scheduledTaskActionOpenUrl"),
    hint: t("agent.scheduledTaskActionPayloadHint_openUrl"),
    badge: "↗",
    tone: "url",
  },
  {
    value: "push",
    label: t("agent.scheduledTaskActionPush"),
    hint: t("agent.scheduledTaskActionPayloadHint_push"),
    badge: "🔔",
    tone: "push",
  },
  {
    value: "workflow",
    label: t("agent.scheduledTaskActionWorkflow"),
    hint: t("agent.scheduledTaskWorkflowHint"),
    badge: "⟲",
    tone: "workflow",
  },
  {
    value: "agentPrompt",
    label: t("agent.scheduledTaskActionAgentPrompt"),
    hint: t("agent.scheduledTaskActionPayloadHint_agentPrompt"),
    badge: "AI",
    tone: "agent",
  },
]);

function projectName(projectId?: string) {
  if (!projectId) return t("agent.scheduledTaskTargetProjectUnset");
  return projects.value.find((project) => project.id === projectId)?.name ?? projectId;
}

function formatDate(value?: string) {
  if (!value) return "--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function actionTypeLabel(type: ScheduledTaskActionType) {
  if (type === "openUrl") return t("agent.scheduledTaskActionOpenUrl");
  if (type === "push") return t("agent.scheduledTaskActionPush");
  if (type === "workflow") return t("agent.scheduledTaskActionWorkflow");
  if (type === "agentPrompt") return t("agent.scheduledTaskActionAgentPrompt");
  return t("agent.scheduledTaskActionShell");
}

function workflowName(workflowId?: string) {
  if (!workflowId) return t("agent.scheduledTaskWorkflowUnset");
  return workflows.value.find((workflow) => workflow.id === workflowId)?.name ?? workflowId;
}

function closeWorkflowDropdown() {
  workflowDropdownOpen.value = false;
  workflowSearch.value = "";
}

function closeProjectDropdown() {
  projectDropdownOpen.value = false;
  projectSearch.value = "";
}

function openWorkflowDropdown() {
  closeProjectDropdown();
  closeSessionDropdown();
  workflowDropdownOpen.value = true;
  workflowSearch.value = "";
}

function openProjectDropdown() {
  closeWorkflowDropdown();
  closeSessionDropdown();
  projectDropdownOpen.value = true;
  projectSearch.value = "";
}

function toggleWorkflowDropdown() {
  if (workflowDropdownOpen.value) {
    closeWorkflowDropdown();
    return;
  }
  openWorkflowDropdown();
}

function toggleProjectDropdown() {
  if (projectDropdownOpen.value) {
    closeProjectDropdown();
    return;
  }
  openProjectDropdown();
}

function selectWorkflow(workflowId: string) {
  const workflow = workflowOptions.value.find((item) => item.id === workflowId) ?? null;
  draft.workflowId = workflowId;
  workflowDropdownOpen.value = false;
  workflowSearch.value = workflow?.name ?? "";
  workflowInputError.value = "";
  void loadWorkflowDetail(workflowId);
}

function selectProject(projectId: string) {
  const project = projectOptions.value.find((item) => item.id === projectId) ?? null;
  const projectChanged = draft.targetProjectId !== projectId;
  draft.targetProjectId = projectId;
  projectDropdownOpen.value = false;
  projectSearch.value = project?.name ?? "";
  if (projectChanged) {
    // 目标项目换了，之前选的会话不再属于这个项目，必须重新选择。
    draft.agentPromptSessionId = "";
    sessionOptions.value = [];
    closeSessionDropdown();
    if (draft.agentPromptSessionMode === "existing") void loadSessionOptions();
  }
}

function handleWorkflowSearchFocus() {
  workflowDropdownOpen.value = true;
}

function handleProjectSearchFocus() {
  projectDropdownOpen.value = true;
}

function handleDocumentPointerDown(event: MouseEvent) {
  const target = event.target instanceof Node ? event.target : null;
  if (!target) return;

  if (workflowDropdownOpen.value && workflowSelectRoot.value && !workflowSelectRoot.value.contains(target)) {
    closeWorkflowDropdown();
  }
  if (projectDropdownOpen.value && projectSelectRoot.value && !projectSelectRoot.value.contains(target)) {
    closeProjectDropdown();
  }
  if (sessionDropdownOpen.value && sessionSelectRoot.value && !sessionSelectRoot.value.contains(target)) {
    closeSessionDropdown();
  }
}


function isShellScriptPath(value: string) {
  return /\.sh$/i.test(value.trim());
}

function syncShellPayloadFromDraft() {
  const payload = draft.actionPayload.trim();
  if (isShellScriptPath(payload)) {
    shellPayloadMode.value = "script";
    shellScriptPath.value = payload;
    shellManualCommand.value = "";
    return;
  }
  shellPayloadMode.value = "manual";
  shellScriptPath.value = "";
  shellManualCommand.value = payload;
}

function handleActionTypeChange(type: ScheduledTaskActionType) {
  draft.actionType = type;
  draft.actionPayload = "";
  if (type === "shell") {
    shellPayloadMode.value = "script";
    shellScriptPath.value = "";
    shellManualCommand.value = "";
  }
  editorError.value = "";
}

function setShellPayloadMode(mode: ShellPayloadMode) {
  shellPayloadMode.value = mode;
  draft.actionPayload = mode === "script" ? shellScriptPath.value : shellManualCommand.value;
  editorError.value = "";
}

function createDraftFromTask(task?: ScheduledTask): ScheduledTaskDraft {
  return {
    name: stripScheduledTaskSessionNamePrefix(task?.name ?? ""),
    schedule: task?.schedule ?? "",
    description: task?.description ?? "",
    enabled: task?.enabled ?? false,
    notifyOnRun: task?.notifyOnRun ?? true,
    actionType: task?.actionType ?? "shell",
    actionPayload: task?.actionPayload ?? "",
    targetProjectId: task?.targetProjectId ?? "",
    agentPromptSessionMode: task?.agentPromptSessionMode === "existing" ? "existing" : "new",
    agentPromptSessionId: task?.agentPromptSessionId ?? "",
    workflowId: task?.workflowId ?? "",
    workflowInput: task?.workflowInput ?? "",
    workingDirectory: task?.workingDirectory ?? "",
  };
}

function assignDraft(next: ScheduledTaskDraft) {
  draft.name = next.name;
  draft.schedule = next.schedule;
  draft.description = next.description;
  draft.enabled = next.enabled;
  draft.notifyOnRun = next.notifyOnRun;
  draft.actionType = next.actionType;
  draft.actionPayload = next.actionPayload;
  draft.targetProjectId = next.targetProjectId ?? "";
  draft.agentPromptSessionMode = next.agentPromptSessionMode === "existing" ? "existing" : "new";
  draft.agentPromptSessionId = next.agentPromptSessionId ?? "";
  draft.workflowId = next.workflowId ?? "";
  draft.workflowInput = next.workflowInput ?? "";
  draft.workingDirectory = next.workingDirectory ?? "";
}

function resetDraft(task?: ScheduledTask) {
  editingTaskId.value = task?.id ?? "";
  scheduleQuickActionsExpanded.value = false;
  assignDraft(createDraftFromTask(task));
  workflowInputEnabled.value = Boolean(task?.workflowInput?.trim());
  workflowInputError.value = "";
  workflowInputAutoSample.value = "";
  if (draft.workflowId) void loadWorkflowDetail(draft.workflowId);
  else workflowDetail.value = null;
  if (draft.actionType === "shell") {
    syncShellPayloadFromDraft();
  } else {
    shellPayloadMode.value = "script";
    shellScriptPath.value = "";
    shellManualCommand.value = "";
  }
  closeSessionDropdown();
  sessionOptions.value = [];
  if (
    draft.actionType === "agentPrompt" &&
    draft.agentPromptSessionMode === "existing" &&
    draft.targetProjectId
  ) {
    // 编辑既有任务时，先按目标项目把当前项目内的会话列表拉回来，便于回显已选会话。
    void loadSessionOptions();
  }
  editorError.value = "";
}

function openCreate() {
  resetDraft();
  editorOpen.value = true;
  closeActionMenu();
}

function fillScheduleQuickAction(value: string) {
  draft.schedule = value;
  editorError.value = "";
}

function isQuickScheduleActive(value: string) {
  return draft.schedule.trim() === value;
}

function toggleScheduleQuickActions() {
  scheduleQuickActionsExpanded.value = !scheduleQuickActionsExpanded.value;
}

function openEdit(task: ScheduledTask) {
  resetDraft(task);
  editorOpen.value = true;
  closeActionMenu();
}

function closeEditor() {
  editorOpen.value = false;
  closeWorkflowDropdown();
  closeProjectDropdown();
  closeSessionDropdown();
  resetDraft();
}

async function selectShellScript() {
  try {
    const selectedPath = await bridge.app.pickFile({
      defaultPath: shellScriptPath.value || undefined,
      filters: [{ name: "Shell Script", extensions: ["sh"] }],
    });
    if (selectedPath) {
      shellScriptPath.value = selectedPath;
      if (shellPayloadMode.value === "script") {
        draft.actionPayload = selectedPath;
      }
      editorError.value = "";
    }
  } catch (errorValue) {
    editorError.value = errorValue instanceof Error ? errorValue.message : String(errorValue);
  }
}

function currentActionPayload() {
  if (draft.actionType === "workflow") return "";
  if (draft.actionType !== "shell") return draft.actionPayload.trim();
  return shellPayloadMode.value === "script"
    ? shellScriptPath.value.trim()
    : shellManualCommand.value.trim();
}

function validateDraft() {
  if (!draft.name.trim()) return t("agent.scheduledTaskNameRequired");
  if (!draft.schedule.trim()) return t("agent.scheduledTaskScheduleRequired");
  const actionPayload = currentActionPayload();
  if (draft.actionType === "workflow" && !(draft.workflowId ?? "").trim()) {
    return t("agent.scheduledTaskWorkflowRequired");
  }
  if (draft.actionType === "workflow" && workflowInputEnabled.value) {
    const inputError = validateWorkflowInput();
    if (inputError) {
      workflowInputError.value = inputError;
      return inputError;
    }
  }
  if (!actionPayload && draft.actionType !== "workflow") {
    if (draft.actionType !== "shell") return t("agent.scheduledTaskActionPayloadRequired");
    return shellPayloadMode.value === "script"
      ? t("agent.scheduledTaskShellScriptRequired")
      : t("agent.scheduledTaskShellManualRequired");
  }
  if (draft.actionType === "agentPrompt" && !(draft.targetProjectId ?? "").trim()) {
    return t("agent.scheduledTaskTargetProjectRequired");
  }
  if (
    draft.actionType === "agentPrompt" &&
    draft.agentPromptSessionMode === "existing" &&
    !(draft.agentPromptSessionId ?? "").trim()
  ) {
    return t("agent.scheduledTaskTargetSessionRequired");
  }
  if (
    draft.actionType === "agentPrompt" &&
    draft.agentPromptSessionMode === "existing" &&
    !sessionOptionsLoading.value &&
    sessionOptions.value.length > 0 &&
    !selectedSession.value
  ) {
    // 会话可能已被归档/删除：列表已加载但找不到所选 id。
    return t("agent.scheduledTaskTargetSessionInvalid");
  }
  if (draft.actionType === "openUrl") {
    if (!/^https?:\/\//i.test(actionPayload)) {
      return t("agent.scheduledTaskUrlInvalid");
    }
  }
  return "";
}

function currentDraft(): ScheduledTaskDraft {
  return {
    name: `${SCHEDULED_TASK_SESSION_NAME_PREFIX}${draft.name.trim()}`,
    schedule: draft.schedule.trim(),
    description: draft.description.trim(),
    enabled: draft.enabled,
    notifyOnRun: draft.notifyOnRun,
    actionType: draft.actionType,
    actionPayload: currentActionPayload(),
    targetProjectId: draft.targetProjectId?.trim() || "",
    agentPromptSessionMode:
      draft.actionType === "agentPrompt" && draft.agentPromptSessionMode === "existing"
        ? "existing"
        : "new",
    // 保留已选会话 id（与「新建会话」模式无关），切换模式回填时不用重新挑。
    agentPromptSessionId:
      draft.actionType === "agentPrompt"
        ? draft.agentPromptSessionId?.trim() || ""
        : "",
    workflowId: draft.workflowId?.trim() || "",
    workflowInput: draft.workflowInput?.trim() || "",
    workingDirectory: draft.workingDirectory?.trim() || "",
  };
}

async function submitEditor() {
  const error = validateDraft();
  if (error) {
    editorError.value = error;
    return;
  }

  try {
    if (editingTaskId.value) {
      await bridge.scheduledTasks.update(editingTaskId.value, currentDraft());
    } else {
      await bridge.scheduledTasks.create(currentDraft());
    }
    await refresh();
    closeEditor();
  } catch (errorValue) {
    editorError.value = errorValue instanceof Error ? errorValue.message : String(errorValue);
  }
}

function requestDelete(task: ScheduledTask) {
  deleteTarget.value = task;
  closeActionMenu();
}

function cancelDelete() {
  deleteTarget.value = null;
}

function toggleActionMenu(taskId: string) {
  openActionMenuTaskId.value = openActionMenuTaskId.value === taskId ? "" : taskId;
}

function closeActionMenu() {
  openActionMenuTaskId.value = "";
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target) return;
  try {
    await bridge.scheduledTasks.delete(target.id);
    await refresh();
  } finally {
    deleteTarget.value = null;
  }
}

async function runNow(task: ScheduledTask) {
  try {
    await bridge.scheduledTasks.runNow(task.id);
    // await refresh();
  } catch (errorValue) {
    console.warn("[scheduled-tasks] run now failed:", errorValue);
  } finally {
    closeActionMenu();
  }
}

async function loadProjects() {
  try {
    projects.value = await bridge.agent.listProjects();
  } catch (errorValue) {
    console.warn("[scheduled-tasks] load projects failed:", errorValue);
  }
}

async function loadWorkflows() {
  try {
    workflows.value = await bridge.workflow.list();
  } catch (errorValue) {
    console.warn("[scheduled-tasks] load workflows failed:", errorValue);
  }
}

async function toggleEnabled(task: ScheduledTask) {
  try {
    await bridge.scheduledTasks.update(task.id, {
      ...createDraftFromTask(task),
      enabled: !task.enabled,
    });
    await refresh();
  } catch (errorValue) {
    console.warn("[scheduled-tasks] toggle enabled failed:", errorValue);
  } finally {
    closeActionMenu();
  }
}

function readLegacyTasks() {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<Partial<ScheduledTask>>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((task): ScheduledTaskDraft | null => {
        const name = task.name?.trim() || t("agent.scheduledTaskUntitled");
        const schedule = task.schedule?.trim() || "";
        const actionPayload = task.actionPayload?.trim() || task.description?.trim() || "";
        if (!schedule || !actionPayload) return null;
        return {
          name,
          schedule,
          description: task.description?.trim() || "",
          enabled: task.enabled !== false,
          notifyOnRun: task.notifyOnRun !== false,
          actionType: task.actionType ?? "shell",
          actionPayload,
          targetProjectId: task.targetProjectId ?? "",
          agentPromptSessionMode:
            task.agentPromptSessionMode === "existing" ? "existing" : "new",
          agentPromptSessionId: task.agentPromptSessionId ?? "",
          workingDirectory: task.workingDirectory ?? "",
        };
      })
      .filter((task): task is ScheduledTaskDraft => task !== null);
  } catch {
    return [];
  }
}

async function migrateLegacyLocalStorageIfNeeded() {
  const legacyTasks = readLegacyTasks();
  if (!legacyTasks.length) return;
  const current = await bridge.scheduledTasks.list();
  if (current.length) return;
  for (const task of legacyTasks) {
    await bridge.scheduledTasks.create(task);
  }
  localStorage.removeItem(LEGACY_STORAGE_KEY);
}

async function refresh() {
  loading.value = true;
  try {
    await Promise.all([loadProjects(), loadWorkflows(), migrateLegacyLocalStorageIfNeeded()]);
    tasks.value = await bridge.scheduledTasks.list();
  } finally {
    loading.value = false;
  }
}

watch(
  shellManualCommand,
  (value) => {
    if (draft.actionType === "shell" && shellPayloadMode.value === "manual") {
      draft.actionPayload = value;
    }
  },
);

watch(
  () => draft.actionType,
  (type) => {
    if (type !== "agentPrompt") {
      draft.targetProjectId = "";
      draft.agentPromptSessionMode = "new";
      draft.agentPromptSessionId = "";
      sessionOptions.value = [];
      closeProjectDropdown();
      closeSessionDropdown();
    }
    if (type !== "workflow") {
      draft.workflowId = "";
      draft.workflowInput = "";
      closeWorkflowDropdown();
    }
    if (type !== "shell") draft.workingDirectory = "";
  },
);

watch(
  () => draft.workflowId,
  () => {
    workflowSearch.value = selectedWorkflow.value?.name ?? "";
  },
);

onMounted(() => {
  stopChangedListener = bridge.scheduledTasks.onChanged((payload) => {
    tasks.value = payload.tasks;
  });
  document.addEventListener("pointerdown", handleDocumentPointerDown);
  void refresh();
});

onUnmounted(() => {
  stopChangedListener?.();
  stopChangedListener = null;
  workflowDropdownOpen.value = false;
  projectDropdownOpen.value = false;
  sessionDropdownOpen.value = false;
  document.removeEventListener("pointerdown", handleDocumentPointerDown);
});

defineExpose({ refresh });
</script>

<template>
  <div class="scheduled-tasks-panel">
    <header class="scheduled-tasks-toolbar">
      <div>
        <h3>{{ t("agent.scheduledTasksListTitle") }}</h3>
        <p>{{ t("agent.scheduledTasksListDesc") }}</p>
      </div>
      <button type="button" class="scheduled-task-create-btn" @click="openCreate">
        {{ t("agent.scheduledTasksCreate") }}
      </button>
    </header>

    <div v-if="loading" class="scheduled-tasks-state">
      {{ t("common.loading") }}
    </div>

    <div v-else-if="!sortedTasks.length" class="scheduled-tasks-empty">
      <div class="scheduled-tasks-empty-icon" aria-hidden="true">⏱</div>
      <h4>{{ t("agent.scheduledTasksEmptyTitle") }}</h4>
      <p>{{ t("agent.scheduledTasksEmptyDesc") }}</p>
      <button type="button" class="btn-primary" @click="openCreate">
        {{ t("agent.scheduledTasksCreate") }}
      </button>
    </div>

    <div
      v-else
      class="scheduled-tasks-list"
      role="table"
      :aria-label="t('agent.scheduledTasksListTitle')"
      @click="closeActionMenu"
    >
      <div class="scheduled-tasks-head" role="row">
        <span role="columnheader">{{ t("agent.scheduledTaskName") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskSchedule") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskAction") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskLastRun") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskNextRun") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskStatus") }}</span>
        <span role="columnheader">{{ t("agent.scheduledTaskActions") }}</span>
      </div>
      <div
        v-for="task in sortedTasks"
        :key="task.id"
        class="scheduled-task-row"
        role="row"
      >
        <div class="scheduled-task-main" role="cell">
          <strong>{{ task.name }}</strong>
          <small v-if="task.description">{{ task.description }}</small>
          <small v-if="task.lastRunMessage" class="scheduled-task-last-message">{{ task.lastRunMessage }}</small>
        </div>
        <code class="scheduled-task-schedule" role="cell">{{ task.schedule }}</code>
        <span class="scheduled-task-action-type" role="cell">
          <span>{{ actionTypeLabel(task.actionType) }}</span>
          <small v-if="task.actionType === 'agentPrompt'">
            {{ projectName(task.targetProjectId) }}
            <template v-if="task.agentPromptSessionMode === 'existing'">
              · {{ t("agent.scheduledTaskSessionModeExisting") }}
            </template>
          </small>
          <small v-else-if="task.actionType === 'workflow'">{{ workflowName(task.workflowId) }}</small>
        </span>
        <span class="scheduled-task-time" role="cell">{{ formatDate(task.lastRunAt) }}</span>
        <span class="scheduled-task-time" role="cell">{{ formatDate(task.nextRunAt) }}</span>
        <span
          class="scheduled-task-status"
          :class="{ enabled: task.enabled, failed: task.lastRunStatus === 'failed', running: task.lastRunStatus === 'running' }"
          role="cell"
        >
          {{ task.enabled ? t("agent.scheduledTaskStatusEnabled") : t("agent.scheduledTaskDisabled") }}
        </span>
        <div class="scheduled-task-actions" role="cell">
          <button
            type="button"
            class="scheduled-task-toggle-btn"
            :class="task.enabled ? 'toggle-disable' : 'toggle-enable'"
            @click.stop="toggleEnabled(task)"
          >
            {{ task.enabled ? t("agent.scheduledTaskDisableAction") : t("agent.scheduledTaskEnableAction") }}
          </button>
          <div class="scheduled-task-actions-menu-wrap">
            <button
              type="button"
              class="scheduled-task-actions-trigger c-flex-x-center"
              :aria-expanded="openActionMenuTaskId === task.id"
              :aria-label="t('agent.scheduledTaskActionsMenu')"
              @click.stop="toggleActionMenu(task.id)"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="5" cy="12" r="1.8" fill="currentColor" />
                <circle cx="12" cy="12" r="1.8" fill="currentColor" />
                <circle cx="19" cy="12" r="1.8" fill="currentColor" />
              </svg>
            </button>
            <Transition name="menu-fade">
              <div v-if="openActionMenuTaskId === task.id" class="scheduled-task-actions-menu">
                <button type="button" @click="runNow(task)">
                  {{ t("agent.scheduledTaskRunNow") }}
                </button>
                <button type="button" @click="openEdit(task)">
                  {{ t("common.edit") }}
                </button>
                <button type="button" class="danger" @click="requestDelete(task)">
                  {{ t("common.delete") }}
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </div>
    </div>

    <Transition name="modal-fade">
      <div v-if="editorOpen" class="scheduled-task-overlay" @mousedown.self="closeEditor">
        <section class="scheduled-task-modal" role="dialog" aria-modal="true">
          <header class="scheduled-task-modal-head">
            <div class="scheduled-task-modal-head-main">
              <p>{{ t("agent.settingsSectionScheduledTasks") }}</p>
              <div class="scheduled-task-modal-title-row">
                <h3>
                  {{ editingTaskId ? t("agent.scheduledTasksEdit") : t("agent.scheduledTasksCreate") }}
                </h3>
              </div>
            </div>
            <button type="button" class="scheduled-task-close" @click="closeEditor">×</button>
          </header>

          <div class="scheduled-task-modal-body">
            <label class="scheduled-task-field">
            <span>{{ t("agent.scheduledTaskName") }}</span>
            <div class="scheduled-task-name-row">
              <span class="scheduled-task-name-prefix">{{ SCHEDULED_TASK_SESSION_NAME_PREFIX }}</span>
              <input
                v-model="draft.name"
                type="text"
                :placeholder="t('agent.scheduledTaskNamePlaceholder')"
                autofocus
                @keydown.enter.prevent="submitEditor"
              />
            </div>
          </label>
          <div class="scheduled-task-field scheduled-task-schedule-field">
            <div class="scheduled-task-schedule-head">
              <div class="scheduled-task-schedule-head-main">
                <span>{{ t("agent.scheduledTaskSchedule") }}</span>
                <a
                  class="scheduled-task-cron-reference"
                  href="https://cron.ciding.cc/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  cron配置参考
                </a>
              </div>
              <button
                type="button"
                class="scheduled-task-schedule-toggle"
                @click="toggleScheduleQuickActions"
              >
                {{ scheduleQuickActionsExpanded ? t('agent.scheduledTaskScheduleQuickActionsToggleCollapse') : t('agent.scheduledTaskScheduleQuickActionsToggleExpand') }}
                <span aria-hidden="true">{{ scheduleQuickActionsExpanded ? '▴' : '▾' }}</span>
              </button>
            </div>
            <div class="scheduled-task-schedule-input-row">
              <input
                v-model="draft.schedule"
                type="text"
                :placeholder="t('agent.scheduledTaskSchedulePlaceholder')"
                @keydown.enter.prevent="submitEditor"
              />
            </div>
            <div class="scheduled-task-quick-actions" :class="{ expanded: scheduleQuickActionsExpanded }">
              <div
                v-for="(row, rowIndex) in visibleScheduleQuickActionRows"
                :key="rowIndex"
                class="scheduled-task-quick-actions-row"
              >
                <button
                  v-for="item in row"
                  :key="item.value"
                  type="button"
                  class="scheduled-task-quick-action"
                  :class="{ active: isQuickScheduleActive(item.value) }"
                  @click="fillScheduleQuickAction(item.value)"
                >
                  {{ item.label }}
                </button>
              </div>
            </div>
            <small>{{ t("agent.scheduledTaskScheduleHint") }}</small>
          </div>
          <div class="scheduled-task-field">
            <span>{{ t("agent.scheduledTaskAction") }}</span>
            <div class="scheduled-task-action-picker" role="listbox" :aria-label="t('agent.scheduledTaskAction')">
              <button
                v-for="option in actionTypeOptions"
                :key="option.value"
                type="button"
                class="scheduled-task-action-option"
                :class="[
                  `tone-${option.tone}`,
                  { active: draft.actionType === option.value },
                ]"
                :aria-pressed="draft.actionType === option.value"
                @click="handleActionTypeChange(option.value)"
              >
                <span class="scheduled-task-action-option-badge">{{ option.badge }}</span>
                <span class="scheduled-task-action-option-text">
                  <strong>{{ option.label }}</strong>
                  <small>{{ option.hint }}</small>
                </span>
                <span class="scheduled-task-action-option-state" aria-hidden="true">
                  {{ draft.actionType === option.value ? "✓" : "" }}
                </span>
              </button>
            </div>
          </div>
          <div class="scheduled-task-action-details" :class="[`tone-${draft.actionType}`]">
            <div class="cover-dom"></div>
            <div v-if="draft.actionType === 'shell'" class="scheduled-task-field scheduled-task-shell-field">
              <div class="scheduled-task-shell-tabs" role="tablist" :aria-label="t('agent.scheduledTaskShellMode')">
                <button
                  type="button"
                  role="tab"
                  :aria-selected="shellPayloadMode === 'manual'"
                  :class="{ active: shellPayloadMode === 'manual' }"
                  @click="setShellPayloadMode('manual')"
                >
                  {{ t("agent.scheduledTaskShellModeManual") }}
                </button>
                <button
                  type="button"
                  role="tab"
                  :aria-selected="shellPayloadMode === 'script'"
                  :class="{ active: shellPayloadMode === 'script' }"
                  @click="setShellPayloadMode('script')"
                >
                  {{ t("agent.scheduledTaskShellModeScript") }}
                </button>
              </div>
              <div v-if="shellPayloadMode === 'script'" class="scheduled-task-shell-panel" role="tabpanel">
                <span>{{ t("agent.scheduledTaskShellScript") }}</span>
                <div class="scheduled-task-file-picker">
                  <button type="button" class="scheduled-task-file-picker-btn" @click="selectShellScript">
                    {{ shellScriptPath ? t("agent.scheduledTaskShellScriptChange") : t("agent.scheduledTaskShellScriptSelect") }}
                  </button>
                  <span class="scheduled-task-file-path" :class="{ empty: !shellScriptPath }">
                    {{ shellScriptPath || t("agent.scheduledTaskShellScriptEmpty") }}
                  </span>
                </div>
                <small>{{ t("agent.scheduledTaskActionPayloadHint_shell") }}</small>
              </div>
              <div v-else class="scheduled-task-shell-panel" role="tabpanel">
                <span>{{ t("agent.scheduledTaskShellManual") }}</span>
                <textarea
                  v-model="shellManualCommand"
                  rows="4"
                  :placeholder="['cd ~', 'pwd'].join('\n')"
                  @input="draft.actionPayload = shellManualCommand"
                />
                <small>{{ t("agent.scheduledTaskShellManualHint") }}</small>
              </div>
            </div>
            <div v-else-if="draft.actionType === 'workflow'" class="scheduled-task-field scheduled-task-workflow-field">
              <span>{{ t("agent.scheduledTaskWorkflow") }}</span>
              <div
                ref="workflowSelectRoot"
                class="scheduled-task-workflow-select"
                :class="{ open: workflowDropdownOpen }"
              >
                <button
                  type="button"
                  class="scheduled-task-workflow-trigger"
                  @click="toggleWorkflowDropdown"
                >
                  <span class="scheduled-task-workflow-trigger-main">
                    <strong v-if="selectedWorkflow">{{ selectedWorkflow.name }}</strong>
                    <strong v-else class="placeholder">{{ t('agent.scheduledTaskWorkflowPlaceholder') }}</strong>
                    <span v-if="selectedWorkflow" class="scheduled-task-workflow-trigger-version">v{{ selectedWorkflow.version }}</span>
                  </span>
                  <span class="scheduled-task-workflow-trigger-icon" aria-hidden="true">▾</span>
                </button>

                <Transition name="menu-fade">
                  <div v-if="workflowDropdownOpen" class="scheduled-task-workflow-panel">
                    <div class="scheduled-task-workflow-search-wrap">
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Zm8.85 11.44 2.58 2.58a1 1 0 0 1-1.42 1.42l-2.58-2.58a1 1 0 0 1 1.42-1.42Z"
                        />
                      </svg>
                      <input
                        v-model="workflowSearch"
                        type="text"
                        :placeholder="t('agent.scheduledTaskWorkflowSearchPlaceholder')"
                        @focus="handleWorkflowSearchFocus"
                      />
                    </div>

                    <div class="scheduled-task-workflow-list">
                      <button
                        type="button"
                        class="scheduled-task-workflow-item"
                        :class="{ active: !draft.workflowId }"
                        @click="selectWorkflow('')"
                      >
                        <span class="scheduled-task-workflow-item-main">
                          <strong>{{ t("agent.scheduledTaskWorkflowPlaceholder") }}</strong>
                        </span>
                      </button>
                      <button
                        v-for="workflow in filteredWorkflowOptions"
                        :key="workflow.id"
                        type="button"
                        class="scheduled-task-workflow-item"
                        :class="{ active: draft.workflowId === workflow.id }"
                        @click="selectWorkflow(workflow.id)"
                      >
                        <span class="scheduled-task-workflow-item-main">
                          <strong>{{ workflow.name }}</strong>
                        </span>
                        <span class="scheduled-task-workflow-item-version">v{{ workflow.version }}</span>
                      </button>
                      <div v-if="!filteredWorkflowOptions.length" class="scheduled-task-workflow-empty">
                        {{ t("agent.scheduledTaskWorkflowEmpty") }}
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
              <small>
                {{ selectedWorkflow?.description || t("agent.scheduledTaskWorkflowHint") }}
              </small>

              <div class="scheduled-task-workflow-input">
                <label class="scheduled-task-workflow-input-toggle">
                  <input
                    type="checkbox"
                    :checked="workflowInputEnabled"
                    @change="toggleWorkflowInput(($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ t("agent.scheduledTaskWorkflowInputEnable") }}</span>
                </label>
                <small class="scheduled-task-workflow-input-hint">
                  {{ t("agent.scheduledTaskWorkflowInputHint") }}
                </small>
                <template v-if="workflowInputEnabled">
                  <textarea
                    v-model="draft.workflowInput"
                    rows="4"
                    spellcheck="false"
                    class="scheduled-task-workflow-input-editor"
                    :placeholder="t('agent.scheduledTaskWorkflowInputPlaceholder')"
                    @input="workflowInputError = ''"
                  />
                  <small v-if="workflowInputError" class="scheduled-task-workflow-input-error">
                    {{ workflowInputError }}
                  </small>
                  <details v-if="workflowInputPreview" class="scheduled-task-workflow-input-declared">
                    <summary>{{ t("agent.scheduledTaskWorkflowInputDeclared") }}</summary>
                    <pre>{{ workflowInputPreview }}</pre>
                  </details>
                </template>
              </div>
            </div>
            <div v-else class="scheduled-task-field">
              <span>{{ t("agent.scheduledTaskActionPayload") }}</span>
              <textarea
                v-model="draft.actionPayload"
                rows="4"
                :placeholder="t(`agent.scheduledTaskActionPayloadPlaceholder_${draft.actionType}`)"
              />
              <small>
                {{
                  draft.actionType === "agentPrompt" && agentPromptAppendToExisting
                    ? t("agent.scheduledTaskActionPayloadHint_agentPromptExisting")
                    : t(`agent.scheduledTaskActionPayloadHint_${draft.actionType}`)
                }}
              </small>
            </div>
            <div v-if="draft.actionType === 'agentPrompt'" class="scheduled-task-field scheduled-task-project-field">
              <span>{{ t("agent.scheduledTaskTargetProject") }}</span>
              <div
                ref="projectSelectRoot"
                class="scheduled-task-project-select"
                :class="{ open: projectDropdownOpen }"
              >
                <button
                  type="button"
                  class="scheduled-task-project-trigger"
                  @click="toggleProjectDropdown"
                >
                  <span class="scheduled-task-project-trigger-main">
                    <strong v-if="selectedProject">{{ selectedProject.name }}</strong>
                    <strong v-else class="placeholder">{{ t('agent.scheduledTaskTargetProjectPlaceholder') }}</strong>
                    <span v-if="selectedProject" class="scheduled-task-project-trigger-sub">{{ selectedProject.rootPath }}</span>
                  </span>
                  <span class="scheduled-task-project-trigger-icon" aria-hidden="true">▾</span>
                </button>

                <Transition name="menu-fade">
                  <div v-if="projectDropdownOpen" class="scheduled-task-project-panel">
                    <div class="scheduled-task-project-search-wrap">
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Zm8.85 11.44 2.58 2.58a1 1 0 0 1-1.42 1.42l-2.58-2.58a1 1 0 0 1 1.42-1.42Z"
                        />
                      </svg>
                      <input
                        v-model="projectSearch"
                        type="text"
                        :placeholder="t('agent.scheduledTaskTargetProjectSearchPlaceholder')"
                        @focus="handleProjectSearchFocus"
                      />
                    </div>

                    <div class="scheduled-task-project-list">
                      <button
                        type="button"
                        class="scheduled-task-project-item"
                        :class="{ active: !draft.targetProjectId }"
                        @click="selectProject('')"
                      >
                        <span class="scheduled-task-project-item-main">
                          <strong>{{ t("agent.scheduledTaskTargetProjectPlaceholder") }}</strong>
                        </span>
                      </button>
                      <button
                        v-for="project in filteredProjectOptions"
                        :key="project.id"
                        type="button"
                        class="scheduled-task-project-item"
                        :class="{ active: draft.targetProjectId === project.id }"
                        @click="selectProject(project.id)"
                      >
                        <span class="scheduled-task-project-item-main">
                          <strong>{{ project.name }}</strong>
                          <small>{{ project.rootPath }}</small>
                        </span>
                      </button>
                      <div v-if="!filteredProjectOptions.length" class="scheduled-task-project-empty">
                        {{ t("agent.scheduledTaskTargetProjectEmpty") }}
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
              <small>
                {{
                  draft.actionType === "agentPrompt" && agentPromptAppendToExisting
                    ? t("agent.scheduledTaskTargetProjectHintExisting")
                    : selectedProject?.description || t("agent.scheduledTaskTargetProjectHint")
                }}
              </small>
            </div>
            <div v-if="draft.actionType === 'agentPrompt'" class="scheduled-task-field scheduled-task-session-mode-field">
              <span>{{ t("agent.scheduledTaskSessionMode") }}</span>
              <div class="scheduled-task-radio-group" role="radiogroup" :aria-label="t('agent.scheduledTaskSessionMode')">
                <label
                  class="scheduled-task-radio"
                  :class="{ active: !agentPromptAppendToExisting }"
                >
                  <input
                    type="radio"
                    name="scheduled-task-session-mode"
                    value="new"
                    :checked="!agentPromptAppendToExisting"
                    @change="setAgentPromptSessionMode('new')"
                  />
                  <span class="scheduled-task-radio-dot" aria-hidden="true"></span>
                  <span class="scheduled-task-radio-label">{{ t("agent.scheduledTaskSessionModeNew") }}</span>
                </label>
                <label
                  class="scheduled-task-radio"
                  :class="{ active: agentPromptAppendToExisting }"
                >
                  <input
                    type="radio"
                    name="scheduled-task-session-mode"
                    value="existing"
                    :checked="agentPromptAppendToExisting"
                    @change="setAgentPromptSessionMode('existing')"
                  />
                  <span class="scheduled-task-radio-dot" aria-hidden="true"></span>
                  <span class="scheduled-task-radio-label">{{ t("agent.scheduledTaskSessionModeExisting") }}</span>
                </label>
              </div>
              <small>
                {{
                  agentPromptAppendToExisting
                    ? t("agent.scheduledTaskSessionModeExistingHint")
                    : t("agent.scheduledTaskSessionModeNewHint")
                }}
              </small>
            </div>
            <div v-if="draft.actionType === 'agentPrompt' && agentPromptAppendToExisting" class="scheduled-task-field scheduled-task-session-field">
              <span>{{ t("agent.scheduledTaskTargetSession") }}</span>
              <div
                ref="sessionSelectRoot"
                class="scheduled-task-project-select scheduled-task-session-select"
                :class="{ open: sessionDropdownOpen }"
              >
                <button
                  type="button"
                  class="scheduled-task-project-trigger"
                  :disabled="!draft.targetProjectId"
                  @click="toggleSessionDropdown"
                >
                  <span class="scheduled-task-project-trigger-main">
                    <strong v-if="selectedSessionLabel">{{ selectedSessionLabel }}</strong>
                    <strong v-else class="placeholder">{{ t('agent.scheduledTaskTargetSessionPlaceholder') }}</strong>
                    <span v-if="selectedSession" class="scheduled-task-project-trigger-sub">
                      {{ formatSessionOptionMeta(selectedSession) }}
                    </span>
                  </span>
                  <span class="scheduled-task-project-trigger-icon" aria-hidden="true">▾</span>
                </button>

                <Transition name="menu-fade">
                  <div v-if="sessionDropdownOpen" class="scheduled-task-project-panel">
                    <div class="scheduled-task-project-search-wrap">
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Zm8.85 11.44 2.58 2.58a1 1 0 0 1-1.42 1.42l-2.58-2.58a1 1 0 0 1 1.42-1.42Z"
                        />
                      </svg>
                      <input
                        v-model="sessionSearch"
                        type="text"
                        :placeholder="t('agent.scheduledTaskTargetSessionSearchPlaceholder')"
                        @focus="handleSessionSearchFocus"
                      />
                    </div>

                    <div class="scheduled-task-project-list">
                      <button
                        v-for="session in filteredSessionOptions"
                        :key="session.id"
                        type="button"
                        class="scheduled-task-project-item"
                        :class="{ active: draft.agentPromptSessionId === session.id }"
                        @click="selectSession(session.id)"
                      >
                        <span class="scheduled-task-project-item-main">
                          <strong>{{ sessionDisplayTitle(session) }}</strong>
                          <small>{{ formatSessionOptionMeta(session) }}</small>
                        </span>
                      </button>
                      <div v-if="sessionOptionsLoading" class="scheduled-task-project-empty">
                        {{ t("common.loading") }}
                      </div>
                      <div
                        v-else-if="!draft.targetProjectId"
                        class="scheduled-task-project-empty"
                      >
                        {{ t("agent.scheduledTaskTargetSessionProjectRequired") }}
                      </div>
                      <div
                        v-else-if="!filteredSessionOptions.length"
                        class="scheduled-task-project-empty"
                      >
                        {{ t("agent.scheduledTaskTargetSessionEmpty") }}
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
              <small>
                {{
                  selectedSession
                    ? t("agent.scheduledTaskTargetSessionSelectedHint", {
                        title: sessionDisplayTitle(selectedSession),
                      })
                    : t("agent.scheduledTaskTargetSessionHint")
                }}
              </small>
            </div>

            <div v-if="draft.actionType === 'shell'" class="scheduled-task-field">
              <span>{{ t("agent.scheduledTaskWorkingDirectory") }}</span>
              <input
                v-model="draft.workingDirectory"
                type="text"
                :placeholder="t('agent.scheduledTaskWorkingDirectoryPlaceholder')"
              />
            </div>
          </div>
          <label class="scheduled-task-field">
            <span>{{ t("agent.scheduledTaskDescription") }}</span>
            <textarea
              v-model="draft.description"
              rows="3"
              :placeholder="t('agent.scheduledTaskDescriptionPlaceholder')"
            />
          </label>
          <p v-if="editorError" class="scheduled-task-error">{{ editorError }}</p>
          </div>

          <footer class="scheduled-task-modal-actions">
            <div class="scheduled-task-modal-actions-main">
              <div class="scheduled-task-enabled">
                <input v-model="draft.enabled" type="checkbox" />
                <span>{{ t("agent.scheduledTaskEnabled") }}</span>
              </div>
              <div class="scheduled-task-enabled">
                <input v-model="draft.notifyOnRun" type="checkbox" />
                <span>{{ t("agent.scheduledTaskNotifyOnRun") }}</span>
              </div>
            </div>
            <div class="scheduled-task-modal-actions-buttons">
              <button type="button" @click="closeEditor">{{ t("common.cancel") }}</button>
              <button type="button" class="btn-primary" @click="submitEditor">
                {{ t("common.save") }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="modal-fade">
      <div v-if="deleteTarget" class="scheduled-task-overlay" @mousedown.self="cancelDelete">
        <section class="scheduled-task-modal scheduled-task-delete-modal" role="dialog" aria-modal="true">
          <div class="scheduled-task-delete-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path fill="currentColor" d="M7 3.5A2.5 2.5 0 0 1 9.5 1h5A2.5 2.5 0 0 1 17 3.5V4h3a1 1 0 1 1 0 2h-1.08l-.76 12.08A3.2 3.2 0 0 1 14.97 21H9.03a3.2 3.2 0 0 1-3.19-2.92L5.08 6H4a1 1 0 0 1 0-2h3v-.5ZM9 4h6v-.5a.5.5 0 0 0-.5-.5h-5a.5.5 0 0 0-.5.5V4Zm-1.92 2 .75 11.95A1.2 1.2 0 0 0 9.03 19h5.94a1.2 1.2 0 0 0 1.2-1.05L16.92 6H7.08Z" />
            </svg>
          </div>
          <p class="scheduled-task-delete-eyebrow">{{ t("agent.scheduledTaskDelete") }}</p>
          <h3>{{ t("agent.scheduledTaskDeleteConfirmTitle", { name: deleteTarget.name }) }}</h3>
          <p class="scheduled-task-delete-desc">
            {{ t("agent.scheduledTaskDeleteConfirmDesc") }}
          </p>
          <footer class="scheduled-task-modal-actions scheduled-task-delete-actions">
            <button type="button" @click="cancelDelete">{{ t("common.cancel") }}</button>
            <button type="button" class="scheduled-task-delete-primary" @click="confirmDelete">
              {{ t("common.delete") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.scheduled-tasks-panel {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  gap: 0.85rem;
}

.scheduled-tasks-toolbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.9rem 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--bg-deep) 68%, transparent);
  box-shadow: var(--shadow-inset-sm);
}

.scheduled-tasks-toolbar h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 15.5px;
  font-weight: 800;
}

.scheduled-tasks-toolbar p {
  margin: 0.32rem 0 0;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.5;
}

.scheduled-task-create-btn {
  flex-shrink: 0;
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 10px 22px rgba(184, 149, 106, 0.24);
  font-size: 13px;
  font-weight: 850;
}

.scheduled-task-create-btn:hover {
  color: #fff;
}

.scheduled-tasks-state,
.scheduled-tasks-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  color: var(--text-muted);
  text-align: center;
}

.scheduled-tasks-empty {
  gap: 0.58rem;
  border: 1px dashed rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-lg);
  background: rgba(255, 252, 247, 0.52);
}

.scheduled-tasks-empty-icon {
  display: grid;
  place-items: center;
  width: 3rem;
  height: 3rem;
  border-radius: 1rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 24px;
}

.scheduled-tasks-empty h4 {
  margin: 0;
  color: var(--text-heading);
  font-size: 16px;
}

.scheduled-tasks-empty p {
  max-width: 24rem;
  margin: 0;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.55;
}

.scheduled-tasks-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.55);
}

.scheduled-tasks-head,
.scheduled-task-row {
  display: grid;
  grid-template-columns: minmax(12rem, 0.4fr) minmax(9rem, 0.1fr) 5rem 7rem 7rem 4rem 6rem;
  gap: 0.5rem;
  align-items: center;
  min-width: 900px;
}

.scheduled-tasks-head {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 0.65rem 0.85rem;
  border-bottom: 1px solid var(--border);
  background: rgba(250, 246, 239, 0.96);
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 850;
}

.scheduled-task-row {
  padding: 0.82rem 0.85rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.12);
}

.scheduled-task-row:last-child {
  border-bottom: 0;
}

.scheduled-task-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
}

.scheduled-task-main strong {
  overflow: hidden;
  color: var(--text);
  font-size: 14px;
  font-weight: 780;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-main small {
  overflow: hidden;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-last-message {
  color: var(--text-faint) !important;
}

.scheduled-task-schedule,
.scheduled-task-action-type,
.scheduled-task-time {
  overflow: hidden;
  padding: 0.34rem 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 8px;
  background: rgba(250, 246, 239, 0.68);
  color: var(--primary-hover);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-schedule {
  font-family: var(--font-mono, ui-monospace, monospace);
}

.scheduled-task-time {
  color: var(--text-muted);
}

.scheduled-task-status {
  justify-self: flex-start;
  padding: 0.22rem 0.52rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.12);
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 850;
}

.scheduled-task-status.enabled {
  background: rgba(52, 132, 82, 0.1);
  color: #348452;
}

.scheduled-task-status.failed {
  background: var(--danger-light);
  color: var(--danger);
}

.scheduled-task-status.running {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.scheduled-task-actions {
  position: relative;
  display: flex;
  justify-content: flex-end;
  gap: 0.4rem;
}

.scheduled-task-actions-menu-wrap {
  position: relative;
}

.scheduled-task-toggle-btn {
  padding: none;
  font-size: var(--text-sm);
  box-shadow: none;
}
.scheduled-task-toggle-btn:hover:not(:disabled) {
  transform: none;
}

.scheduled-task-actions-trigger {
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: none;
}

.scheduled-task-actions-trigger svg {
  width: 1rem;
  height: 1rem;
}

.scheduled-task-actions-trigger:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.scheduled-task-actions-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 0.35rem);
  z-index: 5;
  display: flex;
  min-width: 7.2rem;
  flex-direction: column;
  padding: 0.36rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 28px rgba(110, 86, 54, 0.12);
}

.scheduled-task-actions-menu button {
  justify-content: flex-start;
  padding: 0.42rem 0.58rem;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 11.5px;
  font-weight: 800;
  text-align: left;
}

.scheduled-task-actions-menu button:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.scheduled-task-actions-menu button.danger {
  color: var(--danger);
}

.scheduled-task-actions-menu button.toggle-disable {
  color: var(--danger);
}

.scheduled-task-actions-menu button.toggle-enable {
  color: #348452;
}

.scheduled-task-actions-menu button.danger:hover,
.scheduled-task-actions-menu button.toggle-disable:hover {
  background: var(--danger-light);
  color: var(--danger);
}

.scheduled-task-actions-menu button.toggle-enable:hover {
  background: rgba(52, 132, 82, 0.1);
  color: #348452;
}

.scheduled-task-overlay {
  position: fixed;
  inset: 0;
  z-index: 130;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(58, 54, 50, 0.34);
  backdrop-filter: blur(6px);
}

.scheduled-task-modal {
  display: flex;
  flex-direction: column;
  width: min(560px, 92vw);
  max-height: 90vh;
  overflow: hidden;
  padding: 1rem 1.1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.scheduled-task-modal-head {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0;
  padding-bottom: 0.8rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.12);
}

.scheduled-task-modal-body {
  flex: 1;
  min-height: 0;
  max-height: 700px;
  overflow: auto;
  padding: 0.9rem 0.15rem 0.2rem 0;
}

.scheduled-task-modal-head-main {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.22rem;
}

.scheduled-task-modal-head p {
  margin: 0;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 850;
}

.scheduled-task-modal-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.45rem 0.6rem;
}

.scheduled-task-modal-title-row h3,
.scheduled-task-delete-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 17.5px;
  font-weight: 850;
  line-height: 1.38;
}

.scheduled-task-cron-reference {
  flex-shrink: 0;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 800;
  text-decoration: underline;
  text-underline-offset: 0.14em;
}

.scheduled-task-cron-reference:hover {
  color: var(--primary);
}

.scheduled-task-close {
  width: 1.9rem;
  height: 1.9rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
}

.scheduled-task-field {
  display: flex;
  flex-direction: column;
  gap: 0.36rem;
  margin-bottom: 0.85rem;
}

.scheduled-task-schedule-field {
  gap: 0.45rem;
}

.scheduled-task-schedule-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.scheduled-task-schedule-head-main {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}

.scheduled-task-schedule-head-main span {
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 750;
}

.scheduled-task-schedule-toggle {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary-hover);
  box-shadow: none;
  font-size: 12px;
  font-weight: 850;
  padding: 2px 10px;
}

.scheduled-task-schedule-toggle:hover {
  color: var(--primary);
  transform: none;
}

.scheduled-task-schedule-input-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.scheduled-task-schedule-input-row input {
  flex: 1;
  min-width: 0;
}

.scheduled-task-field span,
.scheduled-task-enabled span {
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 750;
}

.scheduled-task-name-row {
  display: flex;
  align-items: stretch;
  gap: 0.5rem;
}

.scheduled-task-name-prefix {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 0.58rem 0.72rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: rgba(184, 149, 106, 0.08);
  color: var(--primary-hover);
  font-size: 13.5px;
  font-weight: 800;
  white-space: nowrap;
}

.scheduled-task-name-row input,
.scheduled-task-field input,
.scheduled-task-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 0.58rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
  font-size: 13.5px;
}

.scheduled-task-field textarea {
  resize: vertical;
  min-height: 8rem;
  line-height: 1.5;
}

.scheduled-task-workflow-field {
  position: relative;
}

.scheduled-task-workflow-input {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-top: 0.6rem;
  padding-top: 0.6rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.24);
}

.scheduled-task-workflow-input-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  cursor: pointer;
}

.scheduled-task-workflow-input-toggle input {
  width: auto;
  margin: 0;
  box-shadow: none;
  accent-color: var(--primary);
  cursor: pointer;
}

.scheduled-task-workflow-input-toggle span {
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 750;
}

.scheduled-task-workflow-input-hint {
  color: var(--text-faint) !important;
  font-size: 11.5px;
  line-height: 1.5;
}

.scheduled-task-field textarea.scheduled-task-workflow-input-editor {
  min-height: 5.5rem;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
}

.scheduled-task-workflow-input-error {
  color: var(--danger);
  font-size: 11.5px;
  font-weight: 750;
}

.scheduled-task-workflow-input-declared summary {
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 750;
  cursor: pointer;
}

.scheduled-task-workflow-input-declared pre {
  margin: 0.35rem 0 0;
  padding: 0.5rem 0.6rem;
  max-height: 8rem;
  overflow: auto;
  border-radius: 10px;
  background: rgba(31, 29, 26, 0.05);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.scheduled-task-workflow-select {
  position: relative;
  width: 100%;
}

.scheduled-task-workflow-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  width: 100%;
  min-height: 2.55rem;
  padding: 0.38rem 0.5rem 0.38rem 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 12px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(251, 247, 241, 0.94) 100%);
  color: var(--text-secondary);
  box-shadow:
    var(--shadow-inset-sm),
    0 8px 18px rgba(110, 86, 54, 0.07);
  text-align: left;
  transition:
    border-color var(--transition-normal),
    box-shadow var(--transition-normal),
    transform var(--transition-fast),
    background var(--transition-normal);
}

.scheduled-task-workflow-trigger:hover {
  border-color: rgba(184, 149, 106, 0.36);
  background: linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(253, 249, 243, 0.98) 100%);
  transform: translateY(-1px);
}

.scheduled-task-workflow-select.open .scheduled-task-workflow-trigger,
.scheduled-task-workflow-trigger:focus-visible {
  outline: none;
  border-color: rgba(184, 149, 106, 0.52);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 1px var(--primary-ring),
    0 10px 20px rgba(110, 86, 54, 0.1);
}

.scheduled-task-workflow-trigger-main {
  min-width: 0;
  display: flex;
  flex: 1;
  align-items: center;
  gap: 0.35rem;
}

.scheduled-task-workflow-trigger-main strong {
  overflow: hidden;
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-workflow-trigger-main strong.placeholder {
  color: var(--text-faint);
  font-weight: 760;
}

.scheduled-task-workflow-trigger-version {
  flex-shrink: 0;
  padding: 0.12rem 0.34rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 850;
  line-height: 1.1;
}

.scheduled-task-workflow-trigger-icon {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 12px;
  transition: transform var(--transition-normal);
}

.scheduled-task-workflow-select.open .scheduled-task-workflow-trigger-icon {
  transform: rotate(180deg);
}

.scheduled-task-workflow-panel {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 0.32rem);
  z-index: 60;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 30px rgba(110, 86, 54, 0.14);
  backdrop-filter: blur(10px);
}

.scheduled-task-workflow-search-wrap {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.36rem 0.5rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.1);
  background: linear-gradient(180deg, rgba(250, 246, 239, 0.9) 0%, rgba(255, 255, 255, 0.96) 100%);
}

.scheduled-task-workflow-search-wrap svg {
  flex-shrink: 0;
  width: 0.78rem;
  height: 0.78rem;
  color: var(--text-faint);
}

.scheduled-task-workflow-search-wrap input {
  width: 100%;
  padding: 0.04rem 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  font-size: 12.5px;
}

.scheduled-task-workflow-search-wrap input:focus {
  outline: none;
  box-shadow: none;
}

.scheduled-task-workflow-list {
  max-height: 10rem;
  overflow: auto;
  padding: 0.22rem;
}

.scheduled-task-workflow-item {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  width: 100%;
  padding: 0.34rem 0.46rem;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.scheduled-task-workflow-item:hover {
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(184, 149, 106, 0.08);
  color: var(--text-heading);
  transform: none;
}

.scheduled-task-workflow-item.active {
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(145deg, rgba(248, 238, 223, 0.98) 0%, rgba(240, 223, 198, 0.95) 100%);
  color: var(--text-heading);
  box-shadow: 0 8px 16px rgba(184, 149, 106, 0.12);
}

.scheduled-task-workflow-item-main {
  min-width: 0;
  display: flex;
  flex: 1;
  align-items: center;
}

.scheduled-task-workflow-item-main strong {
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 800;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-workflow-item-version {
  flex-shrink: 0;
  padding: 0.1rem 0.34rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 850;
}

.scheduled-task-workflow-empty {
  padding: 0.64rem 0.5rem 0.68rem;
  color: var(--text-faint);
  font-size: 11.5px;
  text-align: center;
}

.scheduled-task-project-field {
  position: relative;
}

.scheduled-task-session-mode-field {
  gap: 0.46rem;
}

.scheduled-task-radio-group {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.scheduled-task-radio {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.42rem 0.7rem 0.42rem 0.55rem;
  border: 1px solid rgba(16, 185, 129, 0.2);
  border-radius: 10px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.99) 0%, rgba(244, 253, 248, 0.95) 100%);
  cursor: pointer;
  transition:
    border-color var(--transition-normal),
    box-shadow var(--transition-normal),
    background var(--transition-normal);
}

.scheduled-task-radio:hover {
  border-color: rgba(16, 185, 129, 0.34);
}

.scheduled-task-radio.active {
  border-color: rgba(16, 185, 129, 0.5);
  background: linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(236, 253, 245, 1) 100%);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 1px rgba(16, 185, 129, 0.14),
    0 7px 16px rgba(16, 185, 129, 0.09);
}

.scheduled-task-radio input {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}

.scheduled-task-radio-dot {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 0.92rem;
  height: 0.92rem;
  border: 1.5px solid rgba(16, 185, 129, 0.4);
  border-radius: 999px;
  background: #fff;
  transition:
    border-color var(--transition-normal),
    box-shadow var(--transition-normal);
}

.scheduled-task-radio-dot::after {
  content: "";
  width: 0.46rem;
  height: 0.46rem;
  border-radius: 999px;
  background: transparent;
  transition: background var(--transition-fast);
}

.scheduled-task-radio.active .scheduled-task-radio-dot {
  border-color: #059669;
}

.scheduled-task-radio.active .scheduled-task-radio-dot::after {
  background: #059669;
}

.scheduled-task-field .scheduled-task-radio-label {
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 800;
}

.scheduled-task-field .scheduled-task-radio.active .scheduled-task-radio-label {
  color: var(--text-heading);
}

.scheduled-task-session-field {
  position: relative;
}

.scheduled-task-session-select .scheduled-task-project-trigger:disabled {
  cursor: not-allowed;
  opacity: 0.6;
  transform: none;
}

.scheduled-task-session-select .scheduled-task-project-trigger:disabled:hover {
  border-color: rgba(16, 185, 129, 0.22);
}

.scheduled-task-project-select {
  position: relative;
  width: 100%;
}

.scheduled-task-project-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.42rem;
  width: 100%;
  min-height: 2.25rem;
  padding: 0.34rem 0.48rem 0.34rem 0.68rem;
  border: 1px solid rgba(16, 185, 129, 0.22);
  border-radius: 11px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.99) 0%, rgba(244, 253, 248, 0.95) 100%);
  color: var(--text-secondary);
  box-shadow:
    var(--shadow-inset-sm),
    0 7px 16px rgba(16, 185, 129, 0.06);
  text-align: left;
  transition:
    border-color var(--transition-normal),
    box-shadow var(--transition-normal),
    transform var(--transition-fast),
    background var(--transition-normal);
}

.scheduled-task-project-trigger:hover {
  border-color: rgba(16, 185, 129, 0.36);
  background: linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(242, 252, 247, 0.98) 100%);
  transform: translateY(-1px);
}

.scheduled-task-project-select.open .scheduled-task-project-trigger,
.scheduled-task-project-trigger:focus-visible {
  outline: none;
  border-color: rgba(16, 185, 129, 0.5);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 1px rgba(16, 185, 129, 0.15),
    0 10px 20px rgba(16, 185, 129, 0.1);
}

.scheduled-task-project-trigger-main {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.08rem;
}

.scheduled-task-project-trigger-main strong {
  overflow: hidden;
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-project-trigger-main strong.placeholder {
  color: var(--text-faint);
  font-weight: 760;
}

.scheduled-task-project-trigger-sub {
  overflow: hidden;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-project-trigger-icon {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
  font-size: 11.5px;
  transition: transform var(--transition-normal);
}

.scheduled-task-project-select.open .scheduled-task-project-trigger-icon {
  transform: rotate(180deg);
}

.scheduled-task-project-panel {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 0.28rem);
  z-index: 60;
  overflow: hidden;
  border: 1px solid rgba(16, 185, 129, 0.18);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 26px rgba(16, 185, 129, 0.12);
  backdrop-filter: blur(10px);
}

.scheduled-task-project-search-wrap {
  display: flex;
  align-items: center;
  gap: 0.32rem;
  padding: 0.32rem 0.48rem;
  border-bottom: 1px solid rgba(16, 185, 129, 0.08);
  background: linear-gradient(180deg, rgba(244, 253, 248, 0.95) 0%, rgba(255, 255, 255, 0.98) 100%);
}

.scheduled-task-project-search-wrap svg {
  flex-shrink: 0;
  width: 0.74rem;
  height: 0.74rem;
  color: var(--text-faint);
}

.scheduled-task-project-search-wrap input {
  width: 100%;
  padding: 0.03rem 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  font-size: 12px;
}

.scheduled-task-project-search-wrap input:focus {
  outline: none;
  box-shadow: none;
}

.scheduled-task-project-list {
  max-height: 9rem;
  overflow: auto;
  padding: 0.2rem;
}

.scheduled-task-project-item {
  display: flex;
  align-items: flex-start;
  gap: 0.42rem;
  width: 100%;
  padding: 0.34rem 0.46rem;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.scheduled-task-project-item:hover {
  border-color: rgba(16, 185, 129, 0.14);
  background: rgba(16, 185, 129, 0.08);
  color: var(--text-heading);
  transform: none;
}

.scheduled-task-project-item.active {
  border-color: rgba(16, 185, 129, 0.26);
  background: linear-gradient(145deg, rgba(236, 253, 245, 0.98) 0%, rgba(220, 252, 231, 0.95) 100%);
  color: var(--text-heading);
  box-shadow: 0 8px 16px rgba(16, 185, 129, 0.12);
}

.scheduled-task-project-item-main {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.08rem;
}

.scheduled-task-project-item-main strong {
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 800;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-project-item-main small {
  overflow: hidden;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-project-empty {
  padding: 0.56rem 0.48rem 0.62rem;
  color: var(--text-faint);
  font-size: 11.5px;
  text-align: center;
}

.scheduled-task-action-picker {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(148px, 1fr));
  gap: 0.5rem;
}


.scheduled-task-action-option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 0.68rem;
  width: 100%;
  padding: 0.7rem 0.78rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 14px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.92) 0%, rgba(250, 246, 239, 0.82) 100%);
  color: var(--text-secondary);
  box-shadow: 0 8px 18px rgba(110, 86, 54, 0.06);
  text-align: left;
  transition: all 0.18s ease;
}

.scheduled-task-action-option:hover {
  transform: translateY(-1px);
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(253, 249, 243, 0.94) 100%);
  box-shadow: 0 12px 22px rgba(110, 86, 54, 0.1);
}

.scheduled-task-action-option.active {
  border-color: rgba(184, 149, 106, 0.55);
  background: linear-gradient(145deg, rgba(248, 238, 223, 0.96) 0%, rgba(240, 223, 198, 0.98) 100%);
  color: var(--text-heading);
  box-shadow: 0 12px 24px rgba(184, 149, 106, 0.16);
}

.scheduled-task-action-option-badge {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  border-radius: 0.75rem;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.02em;
}

.scheduled-task-action-option-text {
  min-width: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.18rem;
}

.scheduled-task-action-option-text strong {
  font-size: 13.5px;
  font-weight: 850;
}

.scheduled-task-action-option-text small {
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.4;
}

.scheduled-task-action-option-state {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--primary-hover);
  font-size: 14px;
  font-weight: 900;
  position: absolute;
  top: 10px;
  right: 10px;
}

.scheduled-task-action-option.tone-shell .scheduled-task-action-option-badge {
  background: rgba(100, 116, 139, 0.12);
  color: #55657c;
}

.scheduled-task-action-option.tone-url .scheduled-task-action-option-badge {
  background: rgba(59, 130, 246, 0.12);
  color: #2563eb;
}

.scheduled-task-action-option.tone-push .scheduled-task-action-option-badge {
  background: rgba(236, 72, 153, 0.12);
  color: #db2777;
}

.scheduled-task-action-option.tone-workflow .scheduled-task-action-option-badge {
  background: rgba(168, 85, 247, 0.12);
  color: #9333ea;
}

.scheduled-task-action-option.tone-agent .scheduled-task-action-option-badge {
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}

.scheduled-task-action-details {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.82rem;
  margin: 0.2rem 0 0.95rem;
  padding: 0.92rem 0.95rem 0.95rem 1rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 18px;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(250, 246, 239, 0.9) 100%);
  box-shadow: 0 12px 28px rgba(110, 86, 54, 0.08);
  overflow: visible;
}

.scheduled-task-action-details .cover-dom {
  width: 100%;
  height: 100%;
  pointer-events: none;
  position: absolute;
  top: 0;
  left: 0;
  border-radius: 18px;
  overflow: hidden;
}
.scheduled-task-action-details .cover-dom::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 5px;
  border-radius: 18px 0 0 18px;
  background: var(--action-accent, rgba(184, 149, 106, 0.8));
}

.scheduled-task-action-details::after {
  content: "";
  position: absolute;
  right: 0;
  top: -2rem;
  width: 8rem;
  height: 8rem;
  background: radial-gradient(circle, var(--action-accent-soft, rgba(184, 149, 106, 0.14)) 0%, rgba(255, 255, 255, 0) 72%);
  pointer-events: none;
}

.scheduled-task-action-details > :deep(.scheduled-task-field),
.scheduled-task-action-details > .scheduled-task-field {
  margin-bottom: 0;
}

.scheduled-task-action-details.tone-shell {
  --action-accent: #55657c;
  --action-accent-soft: rgba(100, 116, 139, 0.14);
}

.scheduled-task-action-details.tone-openUrl {
  --action-accent: #2563eb;
  --action-accent-soft: rgba(59, 130, 246, 0.14);
}

.scheduled-task-action-details.tone-push {
  --action-accent: #db2777;
  --action-accent-soft: rgba(236, 72, 153, 0.14);
}

.scheduled-task-action-details.tone-workflow {
  --action-accent: #9333ea;
  --action-accent-soft: rgba(168, 85, 247, 0.14);
}

.scheduled-task-action-details.tone-agentPrompt {
  --action-accent: #059669;
  --action-accent-soft: rgba(16, 185, 129, 0.14);
}

.scheduled-task-shell-field {
  gap: 0.5rem;
}

.scheduled-task-shell-tabs {
  display: inline-flex;
  align-self: flex-start;
  gap: 0.18rem;
  padding: 0.18rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.08);
}

.scheduled-task-shell-tabs button {
  padding: 0.42rem 0.62rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 12px;
  font-weight: 850;
}

.scheduled-task-shell-tabs button:hover,
.scheduled-task-shell-tabs button.active {
  background: rgba(255, 255, 255, 0.82);
  color: var(--primary-hover);
  transform: none;
}

.scheduled-task-shell-panel {
  display: flex;
  flex-direction: column;
  gap: 0.36rem;
}

.scheduled-task-file-picker {
  display: flex;
  align-items: stretch;
  gap: 0.5rem;
}

.scheduled-task-file-picker-btn {
  flex-shrink: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: 13px;
  font-weight: 850;
}

.scheduled-task-file-picker-btn:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.scheduled-task-file-path {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  box-sizing: border-box;
  padding: 0.58rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scheduled-task-file-path.empty {
  color: var(--text-faint);
  font-family: inherit;
  font-size: 13.5px;
}

.scheduled-task-field input:focus,
.scheduled-task-field textarea:focus,
.scheduled-task-field select:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 1px var(--primary-ring);
}

.scheduled-task-quick-actions {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.scheduled-task-quick-actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.scheduled-task-quick-action {
  min-height: 2rem;
  padding: 0.28rem 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.08);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 12px;
  font-weight: 800;
}

.scheduled-task-quick-action:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  transform: none;
}

.scheduled-task-quick-action.active {
  border-color: rgba(184, 149, 106, 0.52);
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.scheduled-task-field small {
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.45;
}

.scheduled-task-enabled {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin-bottom: 0.3rem;
}

.scheduled-task-enabled input {
  width: 1rem;
  height: 1rem;
  accent-color: var(--primary);
}

.scheduled-task-error {
  margin: 0 0 0.75rem;
  padding: 0.52rem 0.68rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13px;
}

.scheduled-task-modal-actions {
  flex-shrink: 0;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  margin-top: 0;
  padding-top: 0.8rem;
  border-top: 1px solid rgba(184, 149, 106, 0.12);
  background: var(--surface);
}

.scheduled-task-modal-actions-main {
  display: flex;
  flex-direction: column;
  gap: 0.32rem;
  min-width: 0;
}

.scheduled-task-modal-actions-buttons {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: flex-end;
  gap: 0.55rem;
}

.scheduled-task-delete-modal {
  width: min(420px, 92vw);
  text-align: center;
}

.scheduled-task-delete-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4rem;
  height: 4rem;
  margin: 0.25rem auto 0.9rem;
  border-radius: 1.35rem;
  background: linear-gradient(145deg, #ffe9e5 0%, #f3b7ad 100%);
  color: var(--danger);
  box-shadow: 0 16px 34px rgba(199, 91, 91, 0.18);
}

.scheduled-task-delete-icon svg {
  width: 2rem;
  height: 2rem;
}

.scheduled-task-delete-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--danger);
  font-size: 12px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.scheduled-task-delete-desc {
  margin: 0.6rem auto 1rem;
  max-width: 22rem;
  color: var(--text-muted);
  font-size: 13.5px;
  line-height: 1.55;
}

.scheduled-task-delete-actions {
  justify-content: center;
}

.scheduled-task-delete-primary {
  border: 0;
  background: linear-gradient(145deg, #e57f73 0%, #c75b5b 56%, #a84242 100%);
  color: #fff;
  box-shadow: 0 12px 24px rgba(199, 91, 91, 0.24);
}

.scheduled-task-delete-primary:hover {
  color: #fff;
}

.modal-fade-enter-active,
.modal-fade-leave-active,
.menu-fade-enter-active,
.menu-fade-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to,
.menu-fade-enter-from,
.menu-fade-leave-to {
  opacity: 0;
}

.menu-fade-enter-from,
.menu-fade-leave-to {
  transform: translateY(-4px);
}
</style>

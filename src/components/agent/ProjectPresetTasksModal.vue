<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { useToast } from "@/composables/useToast";
import MessageContent from "./MessageContent.vue";
import WorkflowParameterEditor from "@/components/workflow/WorkflowParameterEditor.vue";
import {
  insertTextAtTextarea,
  markdownImageBlock,
  saveMarkdownImagesFromClipboard,
  saveMarkdownImagesFromDrop,
} from "@/utils/markdown-images";
import type {
  ProjectPresetTerminalCommand,
  ProjectPresetTask,
  ProjectPresetTaskDraft,
  ProjectPresetTaskType,
  WorkspaceProject,
} from "@shared/agents/types";
import {
  buildWorkflowCallerInputSample,
  parseRunInputJson,
  parseWorkflowRunInput,
} from "@shared/workflow/run-input";
import type { WorkflowDefinition, WorkflowMeta, WorkflowRun, WorkflowRunProgress, WorkflowRunStatus } from "@shared/workflow/types";

const props = defineProps<{
  open: boolean;
  project: WorkspaceProject | null;
  directRunMode?: boolean;
  editTaskId?: string | null;
}>();

const emit = defineEmits<{
  close: [];
  changed: [];
  "open-session": [sessionId: string];
  "run-ai-task": [content: string];
}>();

const { t } = useI18n({ useScope: "global" });
const toast = useToast();

const tasks = ref<ProjectPresetTask[]>([]);
const workflows = ref<WorkflowMeta[]>([]);
const selectedTaskId = ref<string | null>(null);
const loading = ref(false);
const saving = ref(false);
const runningTaskId = ref<string | null>(null);
const runningTerminalCommandId = ref<string | null>(null);
const error = ref("");
const editorMode = ref<"view" | "edit" | "create">("view");
const markdownEditorMode = ref<"source" | "split" | "preview">("split");
const workflowPickerOpen = ref(false);
const workflowSelectRef = ref<HTMLElement | null>(null);
const workflowRunDialogOpen = ref(false);
const workflowRunTaskName = ref("");
const workflowRunActiveLabel = ref("");
const workflowRunError = ref("");
const workflowRun = ref<WorkflowRun | null>(null);
const workflowRunNodeLabels = ref<Record<string, string>>({});
const silentShellDialogOpen = ref(false);
const silentShellTaskName = ref("");
const silentShellCommand = ref("");
const silentShellOutput = ref("");
const silentShellRunning = ref(false);
const silentShellSuccess = ref<boolean | null>(null);
const markdownPreviewDialogOpen = ref(false);
const markdownPreviewTaskId = ref<string | null>(null);
const markdownPreviewTaskName = ref("");
const markdownPreviewContent = ref("");
const markdownContentTextareaRef = ref<HTMLTextAreaElement | null>(null);
const pendingAutoRunTaskId = ref<string | null>(null);

const taskTypes = computed<Array<{ type: ProjectPresetTaskType; label: string; hint: string }>>(() => [
  { type: "silent_shell", label: t("agent.projectPresetTaskTypeSilentShell"), hint: t("agent.projectPresetTaskTypeSilentShellHint") },
  { type: "terminal_shell", label: t("agent.projectPresetTaskTypeTerminalShell"), hint: t("agent.projectPresetTaskTypeTerminalShellHint") },
  { type: "multi_terminal", label: t("agent.projectPresetTaskTypeMultiTerminal"), hint: t("agent.projectPresetTaskTypeMultiTerminalHint") },
  { type: "ai_task", label: t("agent.projectPresetTaskTypeAiTask"), hint: t("agent.projectPresetTaskTypeAiTaskHint") },
  { type: "workflow", label: t("agent.projectPresetTaskTypeWorkflow"), hint: t("agent.projectPresetTaskTypeWorkflowHint") },
  { type: "markdown", label: t("agent.projectPresetTaskTypeMarkdown"), hint: t("agent.projectPresetTaskTypeMarkdownHint") },
]);

const draft = reactive<ProjectPresetTaskDraft>({
  name: "",
  type: "ai_task",
  content: "",
  description: "",
  workflowId: "",
  workflowInput: "",
  autoClose: false,
  terminalCommands: [],
});

const selectedTask = computed(() => tasks.value.find((task) => task.id === selectedTaskId.value) ?? null);
const modalTitle = computed(() => t("agent.projectPresetModalTitle", { project: props.project?.name ?? "" }));
const isFormMode = computed(() => editorMode.value === "edit" || editorMode.value === "create");
const isEditing = computed(() => editorMode.value === "edit" && Boolean(selectedTask.value));
const showFormCancel = computed(() => editorMode.value !== "create" || tasks.value.length > 0);
const editorPanelKey = computed(() => editorMode.value);
const selectedTypeHint = computed(() => taskTypes.value.find((item) => item.type === selectedTask.value?.type)?.hint ?? "");
const selectedWorkflowName = computed(() => {
  const workflowId = selectedTask.value?.workflowId;
  if (!workflowId) return t("agent.projectPresetModalChooseWorkflow");
  return workflows.value.find((workflow) => workflow.id === workflowId)?.name ?? t("agent.projectPresetModalChooseWorkflow");
});
const selectedDraftWorkflow = computed(() => workflows.value.find((workflow) => workflow.id === draft.workflowId) ?? null);
/**
 * 被引用工作流的完整定义（WorkflowMeta 只有列表信息，运行参数在开始节点上）。
 * 选中工作流后按需拉取，用于提示「这条工作流需要引用方传哪些参数」。
 */
const draftWorkflowDetail = ref<WorkflowDefinition | null>(null);
const draftWorkflowInputEnabled = ref(false);
const draftWorkflowInputError = ref("");
/** 记下自动填充的示例，便于工作流详情稍后返回时同步刷新 */
const draftWorkflowInputAutoSample = ref("");
/**
 * 「该任务执行时会向工作流“开始节点”传入如下参数」的实时预览。
 *
 * 只回显上面编辑框里用户当前填写的内容（格式化后），因此预览与输入始终完全一致，
 * 不会额外掺入开始节点自己声明、但本次没有填写的字段。
 *
 * - 编辑框里的 JSON 还没写完整时不做预览，避免打字过程预览来回闪；
 * - 输入为空时不展示这一块。
 */
const draftWorkflowInputPreview = computed(() => {
  const raw = (draft.workflowInput ?? "").trim();
  if (!raw) return "";
  try {
    return JSON.stringify(parseRunInputJson(raw), null, 2);
  } catch {
    return "";
  }
});
const forceShowMainPresetModal = ref(false);
const useDirectRunShell = computed(() => props.directRunMode && !forceShowMainPresetModal.value);
const shouldShowMainPresetModal = computed(() => props.open && !useDirectRunShell.value);
const workflowRunStatusLabel = computed(() => workflowRun.value ? runStatusLabel(workflowRun.value.status) : t("agent.projectPresetModalWaitingRun"));
const workflowRunNodeEntries = computed(() => {
  const run = workflowRun.value;
  if (!run) return [];
  return Object.entries(run.nodeStates).map(([nodeId, state]) => ({
    nodeId,
    label: workflowRunNodeLabels.value[nodeId] ?? nodeId,
    state,
  }));
});

function runStatusLabel(status: WorkflowRunStatus) {
  return t(`workflow.runStatus.${status}`);
}

function formatValue(value: unknown) {
  if (value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function createTerminalCommand(index: number): ProjectPresetTerminalCommand {
  return {
    id: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${index}`,
    name: t("agent.projectPresetModalTerminalName", { index: index + 1 }),
    command: "",
    autoClose: false,
  };
}

function normalizeDraftTerminalCommands(commands?: ProjectPresetTerminalCommand[]) {
  return (commands ?? []).map((command, index) => ({
    id: command.id || createTerminalCommand(index).id,
    name: command.name || t("agent.projectPresetModalTerminalName", { index: index + 1 }),
    command: command.command || "",
    autoClose: command.autoClose === true,
  }));
}

function ensureDraftTerminalCommand() {
  if (draft.terminalCommands?.length) return;
  draft.terminalCommands = [createTerminalCommand(0)];
}

function addDraftTerminalCommand() {
  const commands = draft.terminalCommands ?? [];
  draft.terminalCommands = [...commands, createTerminalCommand(commands.length)];
}

function removeDraftTerminalCommand(commandId: string) {
  const nextCommands = (draft.terminalCommands ?? []).filter((command) => command.id !== commandId);
  draft.terminalCommands = nextCommands.length ? nextCommands : [createTerminalCommand(0)];
}

function updateDraftTerminalCommand(
  commandId: string,
  field: "name" | "command" | "autoClose",
  value: string | boolean,
) {
  draft.terminalCommands = (draft.terminalCommands ?? []).map((command) => (
    command.id === commandId ? { ...command, [field]: value } : command
  ));
}

function terminalCommandSummary(task: ProjectPresetTask) {
  const count = task.terminalCommands?.length ?? 0;
  return count ? t("agent.projectPresetModalTerminalCount", { count }) : t("agent.projectPresetModalNoTerminalScripts");
}

function resetDraft(type: ProjectPresetTaskType = "ai_task") {
  selectedTaskId.value = null;
  editorMode.value = "create";
  draft.name = "";
  draft.type = type;
  draft.content = "";
  draft.description = "";
  draft.workflowId = "";
  draft.workflowInput = "";
  draftWorkflowInputEnabled.value = false;
  draftWorkflowInputError.value = "";
  draftWorkflowInputAutoSample.value = "";
  draftWorkflowDetail.value = null;
  draft.autoClose = false;
  draft.terminalCommands = type === "multi_terminal" ? [createTerminalCommand(0)] : [];
}

function editTask(task: ProjectPresetTask) {
  selectedTaskId.value = task.id;
  editorMode.value = "view";
  workflowPickerOpen.value = false;
  draft.name = task.name;
  draft.type = task.type;
  draft.content = task.content;
  draft.description = task.description ?? "";
  draft.workflowId = task.workflowId ?? "";
  draft.workflowInput = task.workflowInput ?? "";
  draftWorkflowInputEnabled.value = Boolean(task.workflowInput?.trim());
  draftWorkflowInputError.value = "";
  draftWorkflowInputAutoSample.value = "";
  draft.autoClose = task.autoClose === true;
  draft.terminalCommands = normalizeDraftTerminalCommands(task.terminalCommands);
  if (draft.workflowId) void loadDraftWorkflowDetail(draft.workflowId);
}

/** 拉取被引用工作流详情，用于提示开始节点需要的入参 */
async function loadDraftWorkflowDetail(workflowId: string) {
  if (!workflowId) {
    draftWorkflowDetail.value = null;
    return;
  }
  try {
    const workflow = await bridge.workflow.get(workflowId);
    if (draft.workflowId !== workflowId) return;
    draftWorkflowDetail.value = workflow ?? null;
  } catch {
    draftWorkflowDetail.value = null;
  }
}

function applyDraftWorkflowInputSample() {
  const sample = buildWorkflowCallerInputSample(draftWorkflowDetail.value);
  draft.workflowInput = sample;
  draftWorkflowInputAutoSample.value = sample;
}
/** 用户还没改过的自动示例（或空内容）时才允许被新示例覆盖 */
function canRefreshDraftWorkflowInputSample() {
  const current = (draft.workflowInput ?? "").trim();
  if (!current) return true;
  return current === draftWorkflowInputAutoSample.value.trim();
}

function toggleDraftWorkflowInput(enabled: boolean) {
  draftWorkflowInputEnabled.value = enabled;
  draftWorkflowInputError.value = "";
  if (!enabled) {
    draft.workflowInput = "";
    draftWorkflowInputAutoSample.value = "";
    return;
  }
  if ((draft.workflowInput ?? "").trim()) return;
  // 打开时给出可直接执行的示例，用户在此基础上改值
  applyDraftWorkflowInputSample();
}

/**
 * 工作流详情是异步拉的：「先勾选、后返回」时要用真实声明的字段名刷新示例。
 * 只在用户还没动过编辑框时刷新，避免覆盖用户已填内容。
 */
watch(draftWorkflowDetail, (detail) => {
  if (!draftWorkflowInputEnabled.value) return;
  if (!canRefreshDraftWorkflowInputSample()) return;
  const sample = buildWorkflowCallerInputSample(detail);
  draft.workflowInput = sample;
  draftWorkflowInputAutoSample.value = sample;
});

/** 编辑框内容变化时同步草稿并清掉上一次的 JSON 校验错误（对齐原 textarea 的 @input 行为） */
function onDraftWorkflowInputChange(value: string) {
  draft.workflowInput = value;
  draftWorkflowInputError.value = "";
}

/** 失焦时把合法的 JSON 重新排版，非法则原样保留，等保存时再报错 */
function onDraftWorkflowInputBlur() {
  const raw = (draft.workflowInput ?? "").trim();
  if (!raw) return;
  try {
    draft.workflowInput = JSON.stringify(parseRunInputJson(raw), null, 2);
  } catch {
    // 还没写完整，保持用户输入不动
  }
}

function validateDraftWorkflowInput(): string {
  const raw = (draft.workflowInput ?? "").trim();
  if (!raw) return "";
  try {
    parseRunInputJson(raw);
    return "";
  } catch {
    return t("agent.projectPresetModalWorkflowInputInvalid");
  }
}

async function loadTasks() {
  if (!props.project) return;
  loading.value = true;
  error.value = "";
  try {
    const [taskList, workflowList] = await Promise.all([
      bridge.agent.listProjectPresetTasks(props.project.id),
      bridge.workflow.list(),
    ]);
    tasks.value = taskList;
    workflows.value = workflowList;
    const autoRunTaskId = pendingAutoRunTaskId.value;
    if (autoRunTaskId) {
      const autoTask = taskList.find((task) => task.id === autoRunTaskId);
      pendingAutoRunTaskId.value = null;
      if (autoTask) {
        editTask(autoTask);
        void runTask(autoTask);
        return;
      }
    }
    if (props.editTaskId) {
      const taskToEdit = taskList.find((task) => task.id === props.editTaskId);
      if (taskToEdit) {
        editTask(taskToEdit);
        startEditTask();
      } else if (selectedTaskId.value) {
        const next = taskList.find((task) => task.id === selectedTaskId.value);
        if (next) editTask(next);
        else resetDraft();
      } else if (taskList[0]) {
        editTask(taskList[0]);
      } else {
        resetDraft();
      }
    } else if (selectedTaskId.value) {
      const next = taskList.find((task) => task.id === selectedTaskId.value);
      if (next) editTask(next);
      else resetDraft();
    } else if (taskList[0]) {
      editTask(taskList[0]);
    } else {
      resetDraft();
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

function validateDraft() {
  if (!draft.name.trim()) return t("agent.projectPresetModalNameRequired");
  if (draft.type === "multi_terminal" && !(draft.terminalCommands ?? []).some((command) => command.command.trim())) {
    return t("agent.projectPresetModalTerminalRequired");
  }
  if (draft.type !== "workflow" && draft.type !== "multi_terminal" && !draft.content.trim()) return t("agent.projectPresetModalContentRequired");
  if (draft.type === "workflow" && !draft.workflowId) return t("agent.projectPresetModalWorkflowRequired");
  if (draft.type === "workflow" && draftWorkflowInputEnabled.value) {
    const inputError = validateDraftWorkflowInput();
    if (inputError) {
      draftWorkflowInputError.value = inputError;
      return inputError;
    }
  }
  return "";
}

function buildDraftPayload(): ProjectPresetTaskDraft {
  const terminalCommands = normalizeDraftTerminalCommands(draft.terminalCommands)
    .map((command) => ({
      ...command,
      name: command.name.trim(),
      command: command.command.trim(),
      autoClose: command.autoClose === true,
    }))
    .filter((command) => command.command);
  return {
    name: draft.name,
    type: draft.type,
    content: draft.type === "multi_terminal" ? terminalCommands.map((command) => command.command).join("\n") : draft.content,
    description: draft.description,
    workflowId: draft.workflowId,
    workflowInput: draftWorkflowInputEnabled.value ? (draft.workflowInput ?? "").trim() : "",
    autoClose: draft.autoClose === true,
    terminalCommands,
  };
}

function setDraftTaskType(type: ProjectPresetTaskType) {
  if (draft.type === type) return;
  draft.type = type;
  draft.content = "";
  draft.description = "";
  draft.workflowId = "";
  draft.workflowInput = "";
  draftWorkflowInputEnabled.value = false;
  draftWorkflowInputError.value = "";
  draftWorkflowInputAutoSample.value = "";
  draftWorkflowDetail.value = null;
  draft.autoClose = false;
  draft.terminalCommands = type === "multi_terminal" ? [createTerminalCommand(0)] : [];
  workflowPickerOpen.value = false;
  if (type === "multi_terminal") ensureDraftTerminalCommand();
}

function selectDraftWorkflow(workflowId: string) {
  draft.workflowId = workflowId;
  workflowPickerOpen.value = false;
  draftWorkflowInputError.value = "";
  void loadDraftWorkflowDetail(workflowId);
}

function handleDocumentPointerDown(event: PointerEvent) {
  if (!workflowPickerOpen.value) return;
  const target = event.target as Node | null;
  if (target && workflowSelectRef.value?.contains(target)) return;
  workflowPickerOpen.value = false;
}

onMounted(() => {
  document.addEventListener("pointerdown", handleDocumentPointerDown, true);
  window.addEventListener("forge:run-project-preset-task", handleAutoRunPresetTask as EventListener);
});

function handleAutoRunPresetTask(event: Event) {
  const detail = (event as CustomEvent<{ projectId?: string; taskId?: string }>).detail;
  if (!detail?.taskId || detail.projectId !== props.project?.id) return;
  const task = tasks.value.find((item) => item.id === detail.taskId);
  if (task) {
    editTask(task);
    void runTask(task);
    return;
  }
  pendingAutoRunTaskId.value = detail.taskId;
  if (!loading.value) void loadTasks();
}

onUnmounted(() => {
  document.removeEventListener("pointerdown", handleDocumentPointerDown, true);
  window.removeEventListener("forge:run-project-preset-task", handleAutoRunPresetTask as EventListener);
});

async function saveTask() {
  if (!props.project) return;
  const message = validateDraft();
  if (message) {
    toast.show(message, "info");
    return;
  }

  saving.value = true;
  error.value = "";
  try {
    const payload = buildDraftPayload();
    if (selectedTask.value) {
      await bridge.agent.updateProjectPresetTask(props.project.id, selectedTask.value.id, payload);
      editorMode.value = "view";
      toast.show(t("agent.projectPresetModalUpdated"), "success");
    } else {
      const task = await bridge.agent.createProjectPresetTask(props.project.id, payload);
      selectedTaskId.value = task.id;
      editorMode.value = "view";
      toast.show(t("agent.projectPresetModalCreated"), "success");
    }
    emit("changed");
    if (props.editTaskId) {
      editorMode.value = "view";
    }
    await loadTasks();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    toast.show(error.value, "error");
  } finally {
    saving.value = false;
  }
}

async function deleteTask(task: ProjectPresetTask) {
  if (!props.project) return;
  try {
    await bridge.agent.deleteProjectPresetTask(props.project.id, task.id);
    if (selectedTaskId.value === task.id) resetDraft();
    emit("changed");
    await loadTasks();
    toast.show(t("agent.projectPresetModalDeleted"), "success");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    toast.show(message, "error");
  }
}

async function runTask(task: ProjectPresetTask) {
  if (!props.project) return;
  if (task.type === "ai_task") {
    emit("run-ai-task", task.content);
    return;
  }
  if (task.type === "workflow") {
    await runWorkflowTask(task);
    return;
  }
  if (task.type === "silent_shell") {
    await runSilentShellTask(task);
    return;
  }
  if (task.type === "markdown") {
    openMarkdownPreviewDialog(task);
    return;
  }
  runningTaskId.value = task.id;
  error.value = "";
  try {
    const result = await bridge.agent.runProjectPresetTask(props.project.id, task.id);
    toast.show(result.ok ? t("agent.projectPresetModalExecuted") : result.message, result.ok ? "success" : "error");
    if (result.sessionId) emit("open-session", result.sessionId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    toast.show(message, "error");
  } finally {
    runningTaskId.value = null;
    if (props.directRunMode) emit('close');
  }
}

async function runSilentShellTask(task: ProjectPresetTask) {
  if (!props.project) return;
  runningTaskId.value = task.id;
  error.value = "";
  silentShellDialogOpen.value = true;
  silentShellTaskName.value = task.name;
  silentShellCommand.value = task.content;
  silentShellOutput.value = t("agent.projectPresetModalSilentShellInit");
  silentShellRunning.value = true;
  silentShellSuccess.value = null;
  try {
    const result = await bridge.agent.runProjectPresetTask(props.project.id, task.id);
    silentShellSuccess.value = result.ok;
    silentShellOutput.value = result.message || (result.ok ? t("agent.projectPresetModalSilentShellComplete") : t("agent.projectPresetModalSilentShellFailed"));
    toast.show(result.ok ? t("agent.projectPresetModalSilentExecuted") : t("agent.projectPresetModalSilentFailed"), result.ok ? "success" : "error");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    silentShellSuccess.value = false;
    silentShellOutput.value = message;
    toast.show(message, "error");
  } finally {
    silentShellRunning.value = false;
    runningTaskId.value = null;
  }
}

function closeSilentShellDialog() {
  if (silentShellRunning.value) return;
  silentShellDialogOpen.value = false;
  if (props.directRunMode) emit('close');
}

function openMarkdownPreviewDialog(task: ProjectPresetTask) {
  markdownPreviewTaskId.value = task.id;
  markdownPreviewTaskName.value = task.name;
  markdownPreviewContent.value = task.content;
  markdownPreviewDialogOpen.value = true;
}

function closeMarkdownPreviewDialog() {
  markdownPreviewDialogOpen.value = false;
  markdownPreviewTaskId.value = null;
  if (props.directRunMode) emit('close');
}

function editMarkdownPreviewTask() {
  const task = tasks.value.find((item) => item.id === markdownPreviewTaskId.value);
  if (!task) return;
  markdownPreviewDialogOpen.value = false;
  forceShowMainPresetModal.value = true;
  editTask(task);
  startEditTask();
}

async function runTerminalCommand(task: ProjectPresetTask, command: ProjectPresetTerminalCommand) {
  if (!props.project || !command.command.trim()) return;
  runningTerminalCommandId.value = `${task.id}:${command.id}`;
  error.value = "";
  try {
    const result = await bridge.agent.runProjectPresetTerminalCommand(props.project.id, task.id, command.id);
    toast.show(result.ok ? t("agent.projectPresetModalTerminalExecuted") : result.message, result.ok ? "success" : "error");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    toast.show(message, "error");
  } finally {
    runningTerminalCommandId.value = null;
  }
}

async function runWorkflowTask(task: ProjectPresetTask) {
  if (!props.project || !task.workflowId) return;

  runningTaskId.value = task.id;
  error.value = "";
  workflowRunDialogOpen.value = true;
  workflowRunTaskName.value = task.name;
  workflowRunActiveLabel.value = t("agent.projectPresetModalReady");
  workflowRunError.value = "";
  workflowRun.value = null;
  workflowRunNodeLabels.value = {};

  let unsubscribe: (() => void) | null = null;
  try {
    const workflow = await bridge.workflow.get(task.workflowId);
    if (!workflow) throw new Error(t("agent.projectPresetModalWorkflowMissing"));
    workflowRunNodeLabels.value = Object.fromEntries(workflow.nodes.map((node) => [node.id, node.label]));

    unsubscribe = bridge.workflow.onRunProgress((progress: WorkflowRunProgress) => {
      if (progress.run.workflowId !== workflow.id) return;
      workflowRun.value = progress.run;
      workflowRunActiveLabel.value = progress.activeNodeLabel || runStatusLabel(progress.run.status);
    });

    // 先按开始节点校验静态运行参数（不合法时提前给出提示）
    parseWorkflowRunInput(workflow);
    // 引用方追加传入的参数（选填）：由主进程与开始节点运行参数合并，引用方同名参数优先
    const extraInput = task.workflowInput?.trim()
      ? parseRunInputJson(task.workflowInput)
      : {};
    const run = await bridge.workflow.run(workflow, extraInput);
    workflowRun.value = run;
    workflowRunActiveLabel.value = runStatusLabel(run.status);
    toast.show(t("agent.projectPresetModalWorkflowCompleted", { status: runStatusLabel(run.status) }), run.status === "failed" ? "error" : "success");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    workflowRunError.value = message;
    error.value = message;
    toast.show(message, "error");
  } finally {
    unsubscribe?.();
    runningTaskId.value = null;
  }
}

function closeWorkflowRunDialog() {
  workflowRunDialogOpen.value = false;
  if (props.directRunMode) emit('close');
}

function typeLabel(type: ProjectPresetTaskType) {
  return taskTypes.value.find((item) => item.type === type)?.label ?? type;
}

function startEditTask() {
  if (!selectedTask.value) return;
  editorMode.value = "edit";
}

async function insertLocalImagesToMarkdownContent(resultsPromise: Promise<Array<{ markdown: string }>>) {
  try {
    const results = await resultsPromise;
    if (!results.length) return;
    draft.content = insertTextAtTextarea(
      markdownContentTextareaRef.value,
      draft.content,
      markdownImageBlock(results),
    );
    toast.show(t("agent.projectPresetModalImageSaved", { count: results.length }), "success");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    toast.show(message, "error");
  }
}

function handleMarkdownContentPaste(event: ClipboardEvent) {
  const hasImage = Array.from(event.clipboardData?.items ?? []).some(
    (item) => item.kind === "file" && item.type.startsWith("image/"),
  );
  if (!hasImage) return;
  event.preventDefault();
  void insertLocalImagesToMarkdownContent(saveMarkdownImagesFromClipboard(event));
}

function handleMarkdownContentDrop(event: DragEvent) {
  const hasImage = Array.from(event.dataTransfer?.files ?? []).some((file) => file.type.startsWith("image/"));
  if (!hasImage) return;
  event.preventDefault();
  void insertLocalImagesToMarkdownContent(saveMarkdownImagesFromDrop(event));
}

function cancelForm() {
  if (selectedTask.value) {
    editTask(selectedTask.value);
    return;
  }
  if (tasks.value[0]) editTask(tasks.value[0]);
  else resetDraft();
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      forceShowMainPresetModal.value = false;
      return;
    }
    forceShowMainPresetModal.value = false;
    selectedTaskId.value = props.editTaskId ?? null;
    editorMode.value = props.editTaskId ? "edit" : "view";
    void loadTasks();
  },
);
</script>

<template>
  <Transition name="modal-fade">
    <div
      v-if="open"
      class="modal-overlay preset-task-overlay"
      :class="{ 'direct-run-overlay': useDirectRunShell }"
    >
      <div class="modal preset-task-modal" :class="{ 'direct-run-host': useDirectRunShell }" @click.stop>
        <template v-if="shouldShowMainPresetModal">
        <header class="preset-task-header">
          <div>
            <p class="eyebrow">{{ t("agent.projectPresetModalProject") }}</p>
            <h2>{{ modalTitle }}</h2>
          </div>
          <button type="button" class="icon-close" @click="emit('close')">×</button>
        </header>

        <div class="preset-task-body">
          <aside class="preset-task-list-panel">
            <div class="preset-task-list-head">
              <span>{{ t("agent.projectPresetModalTaskList") }}</span>
              <button type="button" class="mini-btn" @click="resetDraft()">{{ t("agent.projectPresetModalAdd") }}</button>
            </div>
            <div class="preset-task-list-scroll">
              <div v-if="loading" class="preset-empty">{{ t("agent.projectPresetModalLoading") }}</div>
              <div v-else-if="!tasks.length" class="preset-empty">{{ t("agent.projectPresetModalEmpty") }}</div>
              <template v-else>
                <div
                  v-for="task in tasks"
                  :key="task.id"
                  class="preset-task-item"
                  :class="{ active: selectedTaskId === task.id }"
                  role="button"
                  tabindex="0"
                  @click="editTask(task)"
                  @keydown.enter.prevent="editTask(task)"
                  @keydown.space.prevent="editTask(task)"
                >
                  <span class="preset-task-item-main">
                    <span class="preset-task-item-title">{{ task.name }}</span>
                    <span class="preset-task-item-type">{{ typeLabel(task.type) }}</span>
                  </span>
                  <button
                    type="button"
                    class="preset-task-list-run"
                    :disabled="runningTaskId === task.id"
                    @click.stop="runTask(task)"
                    @keydown.enter.stop
                    @keydown.space.stop
                  >
                    {{ task.type === 'markdown' ? t("agent.projectPresetModalView") : runningTaskId === task.id ? t("agent.projectPresetModalExecuting") : t("agent.projectPresetModalExecute") }}
                  </button>
                </div>
              </template>
            </div>
          </aside>

          <section class="preset-task-editor" :class="{ 'markdown-view-mode': !isFormMode && selectedTask?.type === 'markdown' }">
            <Transition name="preset-editor-switch" mode="out-in">
              <div :key="editorPanelKey" class="preset-editor-panel">
            <template v-if="!isFormMode && selectedTask">
              <div class="preset-task-view-head">
                <div>
                  <p class="eyebrow">{{ t("agent.projectPresetModalViewTask") }}</p>
                  <h3>{{ selectedTask.name }}</h3>
                </div>
                <span class="task-type-badge">{{ typeLabel(selectedTask.type) }}</span>
              </div>

              <p class="type-hint view-type-hint">{{ selectedTypeHint }}</p>

              <div class="preset-task-view-grid">
                <div class="view-field">
                  <span>{{ t("agent.projectPresetModalTaskName") }}</span>
                  <strong>{{ selectedTask.name }}</strong>
                </div>
                <div class="view-field">
                  <span>{{ t("agent.projectPresetModalTaskType") }}</span>
                  <strong>{{ typeLabel(selectedTask.type) }}</strong>
                </div>
              </div>

              <div v-if="selectedTask.description" class="view-field view-field-block desc-view-field">
                <span>{{ t("agent.projectPresetModalDescription") }}</span>
                <MessageContent
                  class="preset-markdown-preview desc-markdown-preview"
                  :content="selectedTask.description"
                />
              </div>

              <div v-if="selectedTask.type === 'workflow'" class="view-field view-field-block">
                <span>{{ t("agent.projectPresetModalWorkflow") }}</span>
                <p>{{ selectedWorkflowName }}</p>
              </div>

              <div v-if="selectedTask.type === 'workflow'" class="view-field view-field-block workflow-input-view-field">
                <span>{{ t("agent.projectPresetModalWorkflowInput") }}</span>
                <pre v-if="(selectedTask.workflowInput ?? '').trim()">{{ selectedTask.workflowInput }}</pre>
                <p v-else>{{ t("agent.projectPresetModalWorkflowInputEmpty") }}</p>
              </div>

              <div v-if="selectedTask.type === 'terminal_shell'" class="view-field view-field-block terminal-auto-close-view-field">
                <span>{{ t("agent.projectPresetModalExecutionOptions") }}</span>
                <label class="readonly-checkbox-label">
                  <input type="checkbox" :checked="selectedTask.autoClose === true" disabled />
                  <span>{{ t("agent.projectPresetModalAutoClose") }}</span>
                </label>
              </div>

              <div v-if="selectedTask.type === 'multi_terminal'" class="view-field view-field-block multi-terminal-view-field">
                <span>{{ t("agent.projectPresetModalTerminalScripts") }}</span>
                <div v-if="selectedTask.terminalCommands?.length" class="multi-terminal-view-list">
                  <div
                    v-for="(command, index) in selectedTask.terminalCommands"
                    :key="command.id"
                    class="multi-terminal-view-item"
                  >
                    <div class="multi-terminal-view-title">
                      <div class="multi-terminal-view-title-main">
                        <strong>{{ command.name || t("agent.projectPresetModalTerminalName", { index: index + 1 }) }}</strong>
                        <label class="readonly-checkbox-label multi-terminal-view-auto-close">
                          <input type="checkbox" :checked="command.autoClose === true" disabled />
                          <span>{{ t("agent.projectPresetModalAutoClose") }}</span>
                        </label>
                      </div>
                      <button
                        type="button"
                        class="multi-terminal-single-run-btn"
                        :disabled="runningTerminalCommandId === `${selectedTask.id}:${command.id}`"
                        @click="runTerminalCommand(selectedTask, command)"
                      >
                        {{ runningTerminalCommandId === `${selectedTask.id}:${command.id}` ? t("agent.projectPresetModalExecuting") : t("agent.projectPresetModalSingleRun") }}
                      </button>
                    </div>
                    <pre>{{ command.command }}</pre>
                  </div>
                </div>
                <p v-else>{{ terminalCommandSummary(selectedTask) }}</p>
              </div>

              <div v-else-if="selectedTask.type !== 'workflow'" class="view-field view-field-block content-view-field">
                <span>{{ selectedTask.type === 'markdown' ? t("agent.projectPresetModalMarkdownContent") : t("agent.projectPresetModalTaskContent") }}</span>
                <MessageContent
                  v-if="selectedTask.type === 'markdown' && selectedTask.content"
                  class="preset-markdown-preview"
                  :content="selectedTask.content"
                />
                <pre v-else>{{ selectedTask.content || '—' }}</pre>
              </div>

              <p v-if="error" class="preset-error">{{ error }}</p>

              <div class="preset-task-actions">
                <button type="button" class="danger-text-btn" @click="deleteTask(selectedTask)">
                  {{ t("agent.projectPresetModalDelete") }}
                </button>
                <span class="spacer" />
                <button type="button" class="preview-btn preview-btn-ghost" @click="startEditTask">
                  {{ t("agent.projectPresetModalEdit") }}
                </button>
                <button
                  type="button"
                  class="preview-btn btn-primary"
                  :disabled="runningTaskId === selectedTask.id"
                  @click="runTask(selectedTask)"
                >
                  {{ selectedTask.type === 'markdown' ? t("agent.projectPresetModalView") : runningTaskId === selectedTask.id ? t("agent.projectPresetModalExecuting") : t("agent.projectPresetModalExecute") }}
                </button>
              </div>
            </template>

            <template v-else>
              <div class="form-grid form-grid-title">
                <label class="form-field">
                  <span>{{ t("agent.projectPresetModalTaskName") }}</span>
                  <input v-model="draft.name" class="ui-focus-ring" type="text" :placeholder="t('agent.projectPresetModalNamePlaceholder')" />
                </label>
              </div>

              <div class="form-field task-type-field">
                <span>{{ t("agent.projectPresetModalTaskType") }}</span>
                <div class="task-type-options" role="radiogroup" :aria-label="t('agent.projectPresetModalTaskType')">
                  <button
                    v-for="item in taskTypes"
                    :key="item.type"
                    type="button"
                    class="task-type-option"
                    :class="{ active: draft.type === item.type }"
                    role="radio"
                    :aria-checked="draft.type === item.type"
                    @click="setDraftTaskType(item.type)"
                  >
                    <span class="task-type-option-label">{{ item.label }}</span>
                    <span class="task-type-option-hint">{{ item.hint }}</span>
                  </button>
                </div>
              </div>

              <div class="form-field desc-editor-field">
                <span>{{ t("agent.projectPresetModalDescription") }}</span>
                <div class="markdown-editor-shell desc-editor-shell mode-split">
                  <textarea
                    :value="draft.description ?? ''"
                    @input="draft.description = ($event.target as HTMLTextAreaElement).value"
                    class="ui-focus-ring desc-source-editor"
:placeholder="t('agent.projectPresetModalDescriptionPlaceholder')"
                  />
                  <div class="markdown-preview-pane desc-preview-pane">
                    <MessageContent
                      v-if="(draft.description ?? '').trim()"
                      class="preset-markdown-preview markdown-edit-preview"
                      :content="draft.description ?? ''"
                    />
                    <div v-else class="markdown-preview-empty">{{ t("agent.projectPresetModalPreviewEmpty") }}</div>
                  </div>
                </div>
              </div>

              <label v-if="draft.type === 'terminal_shell'" class="form-field terminal-auto-close-field">
                <span class="checkbox-label">
                  <input
                    v-model="draft.autoClose"
                    type="checkbox"
                  />
                  <span>{{ t("agent.projectPresetModalAutoClose") }}</span>
                </span>
              </label>

              <div v-if="draft.type === 'workflow'" class="form-field workflow-picker-field">
                <span>{{ t("agent.projectPresetModalSelectWorkflow") }}</span>
                <div
                  v-if="workflows.length"
                  ref="workflowSelectRef"
                  class="workflow-select"
                  :class="{ open: workflowPickerOpen }"
                >
                  <button
                    type="button"
                    class="workflow-select-trigger"
                    :aria-expanded="workflowPickerOpen"
                    @click="workflowPickerOpen = !workflowPickerOpen"
                  >
                    <span class="workflow-select-value">
                      <strong>{{ selectedDraftWorkflow?.name || t("agent.projectPresetModalChooseWorkflow") }}</strong>
                      <span>{{ selectedDraftWorkflow?.description || t("agent.projectPresetModalSavedWorkflowHint") }}</span>
                    </span>
                    <span v-if="selectedDraftWorkflow" class="workflow-picker-version">v{{ selectedDraftWorkflow.version }}</span>
                    <svg class="workflow-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
                      <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
                    </svg>
                  </button>

                  <Transition name="workflow-options">
                    <div v-if="workflowPickerOpen" class="workflow-picker-options" role="listbox" :aria-label="t('agent.projectPresetModalWorkflowAria')">
                      <button
                        v-for="workflow in workflows"
                        :key="workflow.id"
                        type="button"
                        class="workflow-picker-option"
                        :class="{ active: draft.workflowId === workflow.id }"
                        role="option"
                        :aria-selected="draft.workflowId === workflow.id"
                        @click="selectDraftWorkflow(workflow.id)"
                      >
                        <span class="workflow-picker-mark" aria-hidden="true">
                          <svg viewBox="0 0 16 16">
                            <path fill="currentColor" d="M6.25 11.35 2.9 8l.7-.7 2.65 2.65 6.15-6.15.7.7-6.85 6.85Z" />
                          </svg>
                        </span>
                        <span class="workflow-picker-main">
                          <strong>{{ workflow.name }}</strong>
                          <span>{{ workflow.description || t("agent.projectPresetModalNoDescription") }}</span>
                        </span>
                        <span class="workflow-picker-version">v{{ workflow.version }}</span>
                      </button>
                    </div>
                  </Transition>
                </div>
                <div v-else class="workflow-picker-empty">{{ t("agent.projectPresetModalNoWorkflow") }}</div>
              </div>

              <div v-if="draft.type === 'workflow' && draft.workflowId" class="form-field workflow-input-field">
                <label class="checkbox-label workflow-input-toggle">
                  <input
                    type="checkbox"
                    :checked="draftWorkflowInputEnabled"
                    @change="toggleDraftWorkflowInput(($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ t("agent.projectPresetModalWorkflowInputEnable") }}</span>
                </label>
                <p class="workflow-input-hint">{{ t("agent.projectPresetModalWorkflowInputHint") }}</p>

                <template v-if="draftWorkflowInputEnabled">
                  <WorkflowParameterEditor
                    :value="draft.workflowInput ?? ''"
                    language="json"
                    :height="190"
                    :invalid="Boolean(draftWorkflowInputError)"
                    :placeholder="t('agent.projectPresetModalWorkflowInputPlaceholder')"
                    @update:value="onDraftWorkflowInputChange"
                    @blur="onDraftWorkflowInputBlur"
                  />
                  <p v-if="draftWorkflowInputError" class="workflow-input-error">{{ draftWorkflowInputError }}</p>
                  <details v-if="draftWorkflowInputPreview" class="workflow-input-declared">
                    <summary>{{ t("agent.projectPresetModalWorkflowInputDeclared") }}</summary>
                    <pre>{{ draftWorkflowInputPreview }}</pre>
                  </details>
                </template>
              </div>

              <div v-if="draft.type === 'multi_terminal'" class="form-field multi-terminal-editor-field">
                <div class="multi-terminal-editor-head">
                  <span>{{ t("agent.projectPresetModalTerminalScripts") }}</span>
                  <button type="button" class="mini-btn" @click="addDraftTerminalCommand">{{ t("agent.projectPresetModalAddTerminal") }}</button>
                </div>
                <div class="multi-terminal-editor-list">
                  <div
                    v-for="(command, index) in draft.terminalCommands"
                    :key="command.id"
                    class="multi-terminal-editor-item"
                  >
                    <div class="multi-terminal-editor-item-head">
                      <input
                        class="ui-focus-ring multi-terminal-name-input"
                        type="text"
                        :value="command.name"
                        :placeholder="t('agent.projectPresetModalTerminalName', { index: index + 1 })"
                        @input="updateDraftTerminalCommand(command.id, 'name', ($event.target as HTMLInputElement).value)"
                      />
                      <button
                        type="button"
                        class="preview-btn preview-btn-ghost multi-terminal-remove-btn"
                        @click="removeDraftTerminalCommand(command.id)"
                      >
                        {{ t("agent.projectPresetModalDelete") }}
                      </button>
                    </div>
                    <label class="multi-terminal-auto-close-checkbox">
                      <input
                        type="checkbox"
                        :checked="command.autoClose === true"
                        @change="updateDraftTerminalCommand(command.id, 'autoClose', ($event.target as HTMLInputElement).checked)"
                      />
                      <span>{{ t("agent.projectPresetModalAutoClose") }}</span>
                    </label>
                    <textarea
                      class="ui-focus-ring multi-terminal-command-input"
                      :value="command.command"
:placeholder="t('agent.projectPresetModalTerminalPlaceholder')"
                      @input="updateDraftTerminalCommand(command.id, 'command', ($event.target as HTMLTextAreaElement).value)"
                    />
                  </div>
                </div>
              </div>

              <div v-else-if="draft.type === 'markdown'" class="form-field form-field-content markdown-editor-field">
                <div class="markdown-editor-head">
                  <span>{{ t("agent.projectPresetModalMarkdownContent") }}</span>
                  <div class="markdown-mode-tabs" role="radiogroup" :aria-label="t('agent.projectPresetModalMarkdownModeAria')">
                    <button
                      type="button"
                      class="markdown-mode-tab"
                      :class="{ active: markdownEditorMode === 'source' }"
                      role="radio"
                      :aria-checked="markdownEditorMode === 'source'"
                      @click="markdownEditorMode = 'source'"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path fill="currentColor" d="M5.35 3.15 2.5 6l2.85 2.85-.7.7L1.1 6l3.55-3.55.7.7Zm5.3-.7L14.2 6l-3.55 3.55-.7-.7L12.8 6 9.95 3.15l.7-.7ZM7.15 11.8l-1-.25 2.7-10.35 1 .25-2.7 10.35Z" />
                      </svg>
                      {{ t("agent.projectPresetModalSourceEdit") }}
                      <span v-if="markdownEditorMode === 'source'" class="markdown-mode-on">ON</span>
                    </button>
                    <button
                      type="button"
                      class="markdown-mode-tab"
                      :class="{ active: markdownEditorMode === 'split' }"
                      role="radio"
                      :aria-checked="markdownEditorMode === 'split'"
                      @click="markdownEditorMode = 'split'"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path fill="currentColor" d="M2.5 3A1.5 1.5 0 0 1 4 1.5h8A1.5 1.5 0 0 1 13.5 3v10A1.5 1.5 0 0 1 12 14.5H4A1.5 1.5 0 0 1 2.5 13V3Zm5 10.5V2.5H4a.5.5 0 0 0-.5.5v10a.5.5 0 0 0 .5.5h3.5Zm1 0H12a.5.5 0 0 0 .5-.5V3a.5.5 0 0 0-.5-.5H8.5v11Z" />
                      </svg>
                      {{ t("agent.projectPresetModalSplitPreview") }}
                      <span v-if="markdownEditorMode === 'split'" class="markdown-mode-on">ON</span>
                    </button>
                    <button
                      type="button"
                      class="markdown-mode-tab"
                      :class="{ active: markdownEditorMode === 'preview' }"
                      role="radio"
                      :aria-checked="markdownEditorMode === 'preview'"
                      @click="markdownEditorMode = 'preview'"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path fill="currentColor" d="M8 3.25c3.1 0 5.28 2.12 6.45 4.18a1.15 1.15 0 0 1 0 1.14C13.28 10.63 11.1 12.75 8 12.75S2.72 10.63 1.55 8.57a1.15 1.15 0 0 1 0-1.14C2.72 5.37 4.9 3.25 8 3.25Zm0 1C5.35 4.25 3.46 6.08 2.43 8 3.46 9.92 5.35 11.75 8 11.75s4.54-1.83 5.57-3.75C12.54 6.08 10.65 4.25 8 4.25Zm0 1.35A2.4 2.4 0 1 1 8 10.4 2.4 2.4 0 0 1 8 5.6Zm0 1A1.4 1.4 0 1 0 8 9.4 1.4 1.4 0 0 0 8 6.6Z" />
                      </svg>
                      {{ t("agent.projectPresetModalPreviewOnly") }}
                      <span v-if="markdownEditorMode === 'preview'" class="markdown-mode-on">ON</span>
                    </button>
                  </div>
                </div>

                <div class="markdown-editor-shell" :class="`mode-${markdownEditorMode}`">
                  <textarea
                    v-if="markdownEditorMode !== 'preview'"
                    ref="markdownContentTextareaRef"
                    v-model="draft.content"
                    class="ui-focus-ring preset-task-content markdown-source-editor"
:placeholder="t('agent.projectPresetModalMarkdownPlaceholder')"
                    @paste="handleMarkdownContentPaste"
                    @drop="handleMarkdownContentDrop"
                    @dragover.prevent
                  />
                  <div v-if="markdownEditorMode !== 'source'" class="markdown-preview-pane">
                    <MessageContent
                      v-if="draft.content.trim()"
                      class="preset-markdown-preview markdown-edit-preview"
                      :content="draft.content"
                    />
                    <div v-else class="markdown-preview-empty">{{ t("agent.projectPresetModalPreviewEmpty") }}</div>
                  </div>
                </div>
              </div>

              <label v-else-if="draft.type !== 'workflow'" class="form-field form-field-content">
                <span>{{ t("agent.projectPresetModalTaskContent") }}</span>
                <textarea
                  v-model="draft.content"
                  class="ui-focus-ring preset-task-content"
                  :placeholder="draft.type === 'terminal_shell' || draft.type === 'silent_shell' ? t('agent.projectPresetModalShellPlaceholder') : t('agent.projectPresetModalTaskContentPlaceholder')"
                />
              </label>

              <p v-if="error" class="preset-error">{{ error }}</p>

              <div class="preset-task-actions">
                <button v-if="selectedTask" type="button" class="danger-text-btn" @click="deleteTask(selectedTask)">
                  {{ t("agent.projectPresetModalDelete") }}
                </button>
                <span class="spacer" />
                <button
                  v-if="showFormCancel"
                  type="button"
                  class="preview-btn preview-btn-ghost"
                  @click="cancelForm"
                >
                  {{ t("agent.projectPresetModalCancel") }}
                </button>
                <button type="button" class="preview-btn" :disabled="saving" @click="saveTask">
                  {{ isEditing ? t("agent.projectPresetModalSave") : t("agent.projectPresetModalCreate") }}
                </button>
                <button
                  v-if="selectedTask"
                  type="button"
                  class="preview-btn btn-primary"
                  :disabled="runningTaskId === selectedTask.id"
                  @click="runTask(selectedTask)"
                >
                  {{ selectedTask.type === 'markdown' ? t("agent.projectPresetModalView") : runningTaskId === selectedTask.id ? t("agent.projectPresetModalExecuting") : t("agent.projectPresetModalExecute") }}
                </button>
              </div>
            </template>
              </div>
            </Transition>
          </section>
        </div>
        </template>

        <Transition name="modal-fade">
          <div v-if="silentShellDialogOpen" class="silent-shell-dialog-layer">
            <section class="silent-shell-dialog" @click.stop>
              <header class="silent-shell-dialog-head">
                <div>
                  <p class="eyebrow">{{ t("agent.projectPresetModalSilentShell") }}</p>
                  <h3>{{ silentShellTaskName }}</h3>
                </div>
                <span
                  class="silent-shell-status"
                  :class="{
                    running: silentShellRunning,
                    success: silentShellSuccess === true,
                    failed: silentShellSuccess === false,
                  }"
                >
                  {{ silentShellRunning ? t("agent.projectPresetModalExecuting") : silentShellSuccess === false ? t("agent.projectPresetModalSilentShellFailed") : t("agent.projectPresetModalSilentShellComplete") }}
                </span>
              </header>

              <div class="silent-shell-command">
                <span>{{ t("agent.projectPresetModalSilentShellCommand") }}</span>
                <pre>{{ silentShellCommand }}</pre>
              </div>

              <div class="silent-shell-output">
                <span>{{ t("agent.projectPresetModalTerminalOutput") }}</span>
                <pre>{{ silentShellOutput }}</pre>
              </div>

              <footer class="silent-shell-dialog-actions">
                <button
                  type="button"
                  class="preview-btn preview-btn-ghost"
                  :disabled="silentShellRunning"
                  @click="closeSilentShellDialog"
                >
                  {{ t("common.close") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div v-if="markdownPreviewDialogOpen" class="markdown-preview-dialog-layer">
            <section class="markdown-preview-dialog" @click.stop>
              <header class="markdown-preview-dialog-head">
                <div>
                  <p class="eyebrow">{{ t("agent.projectPresetModalMarkdownPreview") }}</p>
                  <h3>{{ markdownPreviewTaskName }}</h3>
                </div>
                <button type="button" class="icon-close" @click="closeMarkdownPreviewDialog">×</button>
              </header>

              <div class="markdown-preview-dialog-body">
                <MessageContent
                  v-if="markdownPreviewContent.trim()"
                  class="preset-markdown-preview markdown-dialog-content"
                  :content="markdownPreviewContent"
                />
                <div v-else class="markdown-preview-empty">{{ t("agent.projectPresetModalNoMarkdown") }}</div>
              </div>

              <footer class="markdown-preview-dialog-actions">
                <button type="button" class="preview-btn preview-btn-ghost" @click="editMarkdownPreviewTask">
                  {{ t("agent.projectPresetModalEdit") }}
                </button>
                <button type="button" class="preview-btn preview-btn-ghost" @click="closeMarkdownPreviewDialog">
                  {{ t("common.close") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div v-if="workflowRunDialogOpen" class="workflow-run-dialog-layer">
            <section class="workflow-run-dialog" @click.stop>
              <header class="workflow-run-dialog-head">
                <div>
                  <p class="eyebrow">{{ t("agent.projectPresetModalWorkflowRun") }}</p>
                  <h3>{{ workflowRunTaskName }}</h3>
                </div>
                <span class="workflow-run-status" :class="workflowRun?.status">
                  {{ workflowRunStatusLabel }}
                </span>
              </header>

              <div class="workflow-run-current">
                <span>{{ t("agent.projectPresetModalCurrentStep") }}</span>
                <strong>{{ workflowRunActiveLabel || t("agent.projectPresetModalWaitingProgress") }}</strong>
              </div>

              <div class="workflow-run-timeline">
                <div v-if="!workflowRunNodeEntries.length" class="workflow-run-empty">
                  {{ t("agent.projectPresetModalWaitingWorkflow") }}
                </div>
                <div
                  v-for="entry in workflowRunNodeEntries"
                  :key="entry.nodeId"
                  class="workflow-run-node"
                  :class="entry.state.status"
                >
                  <span class="workflow-run-node-dot" />
                  <div class="workflow-run-node-body">
                    <div class="workflow-run-node-title">
                    <strong>{{ entry.label }}</strong>
                      <span>{{ runStatusLabel(entry.state.status) }}</span>
                    </div>
                    <pre v-if="entry.state.error" class="workflow-run-node-error">{{ entry.state.error }}</pre>
                    <pre v-else-if="entry.state.output" class="workflow-run-node-output">{{ formatValue(entry.state.output) }}</pre>
                  </div>
                </div>
              </div>

              <div v-if="workflowRunError" class="workflow-run-error">
                {{ workflowRunError }}
              </div>

              <footer class="workflow-run-dialog-actions">
                <button type="button" class="preview-btn preview-btn-ghost" @click="closeWorkflowRunDialog">
                  {{ t("agent.projectPresetModalCancel") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.preset-task-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(58, 54, 50, 0.36);
  backdrop-filter: blur(6px);
}

.preset-task-modal {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 0;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
  width: min(980px, calc(100vw - 72px));
  min-height: 50rem;
  max-height: min(760px, calc(100vh - 64px));
  font-size: 14px;
}

.preset-task-modal.direct-run-host {
  width: auto;
  min-width: 0;
  min-height: 0;
  max-width: none;
  max-height: none;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  overflow: visible;
}

.direct-run-overlay {
  padding: 1rem;
}

.direct-run-host .silent-shell-dialog-layer,
.direct-run-host .markdown-preview-dialog-layer,
.direct-run-host .workflow-run-dialog-layer {
  position: static;
  inset: auto;
  padding: 0;
  background: transparent;
  backdrop-filter: none;
}

.preset-task-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.25rem 1.5rem;
  border-bottom: 1px solid var(--border);
  background: linear-gradient(180deg, var(--surface), var(--bg));
}

.preset-task-header h2 {
  margin: 0;
  font-size: 18px;
}

.eyebrow {
  margin: 0 0 0.25rem;
  font-size: 12.5px;
  color: var(--text-faint);
}

.icon-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.15rem;
  height: 2.15rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: 18.5px;
  line-height: 1;
  box-shadow: var(--shadow-raised-sm);
}

.icon-close:hover {
  background: rgba(184, 149, 106, 0.12);
  border-color: rgba(184, 149, 106, 0.18);
}

.preset-task-body {
  display: grid;
  grid-template-columns: 300px 1fr;
  min-height: 0;
  flex: 1;
}

.preset-task-list-panel {
  display: flex;
  min-height: 0;
  flex-direction: column;
  padding: 1.25rem 1.15rem;
  border-right: 1px solid var(--border);
  background: linear-gradient(180deg, rgba(250, 246, 239, 0.72), var(--bg));
  overflow: hidden;
}

.preset-task-list-head {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.95rem;
  font-weight: 600;
  font-size: 15.5px;
}

.preset-task-list-scroll {
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding-right: 0.25rem;
}

.mini-btn {
  padding: 0.35rem 0.68rem;
  border-radius: 999px;
  font-size: 13px;
  background: var(--surface);
  color: var(--text-secondary);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-raised-sm);
}

.preset-empty {
  padding: 1rem;
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text-faint);
  font-size: 14.5px;
  text-align: center;
}

.preset-task-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  width: 100%;
  gap: 0.75rem;
  padding: 0.95rem 1rem;
  border: 1px solid transparent;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  text-align: left;
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.8), var(--shadow-raised-sm);
  cursor: pointer;
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    transform 0.16s ease;
}

.preset-task-item + .preset-task-item {
  margin-top: 0.55rem;
}

.preset-task-item:hover,
.preset-task-item.active {
  background: var(--surface);
  border-color: rgba(184, 149, 106, 0.22);
  box-shadow: var(--shadow-raised-sm);
}

.preset-task-item.active {
  background: linear-gradient(145deg, #fffaf3 0%, #f7efe5 100%);
  border-color: rgba(184, 149, 106, 0.38);
}

.preset-task-item-main {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.35rem;
}

.preset-task-item-title {
  max-width: 100%;
  color: var(--text);
  font-size: 16px;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preset-task-item-type,
.type-hint {
  color: var(--text-faint);
  font-size: 14px;
}

.preset-task-list-run {
  flex-shrink: 0;
  padding: 0.36rem 0.62rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.9);
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
  box-shadow: var(--shadow-raised-sm);
  cursor: pointer;
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    transform 0.16s ease;
}

.preset-task-list-run:hover:not(:disabled) {
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.42);
  transform: translateY(-1px);
}

.preset-task-list-run:disabled {
  opacity: 0.62;
  cursor: wait;
}

.preset-task-editor {
  min-height: 0;
  padding: 1.3rem 1.5rem;
  overflow: auto;
}

.preset-task-editor.markdown-view-mode {
  display: flex;
  flex-direction: column;
}

.preset-editor-panel {
  min-height: 100%;
}

.preset-task-view-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.8rem;
}

.preset-task-view-head h3 {
  margin: 0;
  color: var(--text);
  font-size: 20.5px;
  font-weight: 800;
}

.task-type-badge {
  flex-shrink: 0;
  padding: 0.35rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 14px;
  font-weight: 800;
}

.view-type-hint {
  margin: 0 0 1.05rem;
}

.preset-task-view-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.8rem;
  margin-bottom: 0.9rem;
}

.view-field {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.85rem 0.95rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.72);
  box-shadow: var(--shadow-raised-sm);
}

.view-field span {
  color: var(--text-faint);
  font-size: 13.5px;
  font-weight: 700;
}

.view-field strong,
.view-field p {
  margin: 0;
  color: var(--text);
  font-size: 15.5px;
  font-weight: 700;
  line-height: 1.6;
}

.view-field-block {
  margin-bottom: 0.9rem;
}

.content-view-field {
  /* min-height: 200px; */
  height: 10rem;
}

.markdown-view-mode .preset-task-view-head {
  margin-bottom: 0.45rem;
}

.markdown-view-mode .view-type-hint {
  margin-bottom: 0.7rem;
  color: var(--text-faint);
}

.markdown-view-mode .preset-task-view-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.55rem;
  margin-bottom: 0.55rem;
}

.markdown-view-mode .view-field:not(.content-view-field) {
  padding: 0.55rem 0.7rem;
  border-color: rgba(184, 149, 106, 0.12);
  background: rgba(250, 246, 239, 0.42);
  box-shadow: none;
}

.markdown-view-mode .view-field:not(.content-view-field) span {
  font-size: 12px;
}

.markdown-view-mode .view-field:not(.content-view-field) strong,
.markdown-view-mode .view-field:not(.content-view-field) p {
  color: var(--text-secondary);
  font-size: 14px;
  line-height: 1.45;
}

.markdown-view-mode .content-view-field {
  flex: 1;
  min-height: 18rem;
  max-height: 270px;
  height: auto;
  padding: 1rem 1.05rem;
  border-color: rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.86);
}

.markdown-view-mode .content-view-field > span {
  color: var(--primary-hover);
  font-size: 14px;
}

.markdown-view-mode .preset-task-actions {
  margin-top: 0.4rem;
}

.content-view-field pre {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
  font-family: inherit;
  font-size: 15.5px;
  font-weight: 650;
  line-height: 1.7;
}

.multi-terminal-view-field {
  gap: 0.7rem;
  height: auto;
}

.multi-terminal-view-list {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  max-height: 23rem;
  overflow-y: auto;
}

.multi-terminal-view-item {
  padding: 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 12px;
  background: rgba(250, 246, 239, 0.52);
}

.multi-terminal-view-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.45rem;
}

.multi-terminal-view-title-main {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem 0.8rem;
}

.multi-terminal-view-title strong {
  color: var(--text);
  font-size: 14.5px;
  font-weight: 800;
}

.multi-terminal-view-auto-close {
  font-size: 13px;
}

.multi-terminal-view-auto-close span {
  font-size: 13px;
}

.terminal-auto-close-view-field {
  align-items: flex-start;
}

.multi-terminal-single-run-btn {
  flex-shrink: 0;
  padding: 0.36rem 0.64rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.84);
  color: var(--primary-hover);
  font-size: 12px;
  font-weight: 800;
  box-shadow: var(--shadow-raised-sm);
}

.multi-terminal-single-run-btn:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.multi-terminal-single-run-btn:disabled {
  opacity: 0.62;
  cursor: wait;
}

.multi-terminal-view-item pre {
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 14.5px;
  font-weight: 650;
  line-height: 1.55;
}

.preset-markdown-preview {
  flex: 1;
  min-height: 0;
  overflow: auto;
  color: var(--text);
  font-size: 15.5px;
  line-height: 1.7;
}

.preset-markdown-preview :deep(a) {
  word-break: break-all;
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 220px;
  gap: 0.75rem;
}

.form-grid-title {
  grid-template-columns: 1fr;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-bottom: 0.95rem;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-secondary);
}

.form-field input,
.form-field select,
.form-field textarea {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 15px;
  font-weight: 600;
}

.form-field input,
.form-field select {
  height: 2.4rem;
  padding: 0 0.9rem;
}

.checkbox-label,
.multi-terminal-auto-close-checkbox,
.readonly-checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 700;
}

.checkbox-label input,
.multi-terminal-auto-close-checkbox input,
.readonly-checkbox-label input {
  width: auto;
  height: auto;
  margin: 0;
  accent-color: var(--primary);
}

.readonly-checkbox-label input:disabled {
  cursor: default;
  opacity: 0.75;
}

.readonly-checkbox-label span {
  color: var(--text-secondary);
  font-size: 14px;
}

.terminal-auto-close-field {
  margin-bottom: 0.85rem;
}

.multi-terminal-auto-close-checkbox {
  margin-bottom: 0.55rem;
}

.task-type-field {
  margin-bottom: 1.05rem;
}

.task-type-options {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 0.38rem;
}

.task-type-option {
  display: flex;
  min-height: 3.05rem;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 0.16rem;
  padding: 0.46rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  text-align: left;
  box-shadow: var(--shadow-raised-sm);
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}

.task-type-option:hover {
  border-color: rgba(184, 149, 106, 0.32);
  background: var(--surface);
}

.task-type-option.active {
  border-color: rgba(184, 149, 106, 0.55);
  background: linear-gradient(145deg, #fff8ef 0%, #f3e4d2 100%);
  color: var(--primary-hover);
  box-shadow: var(--shadow-inset-sm);
}

.task-type-option-label {
  font-size: 13px;
  font-weight: 800;
  color: var(--text);
}

.task-type-option-hint {
  display: -webkit-box;
  overflow: hidden;
  font-size: 10px;
  line-height: 1.22;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.task-type-option.active .task-type-option-label {
  color: var(--primary-hover);
}

.workflow-picker-field {
  margin-bottom: 1.05rem;
}

.multi-terminal-editor-field {
  margin-bottom: 1.05rem;
}

.multi-terminal-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  margin-bottom: 0.55rem;
}

.multi-terminal-editor-head > span {
  color: var(--text);
  font-size: 14.5px;
  font-weight: 800;
}

.multi-terminal-editor-list {
  display: flex;
  flex-direction: column;
  gap: 0.72rem;
  max-height: 17rem;
  overflow-y: auto;
}

.multi-terminal-editor-item {
  padding: 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.74);
  box-shadow: var(--shadow-raised-sm);
}

.multi-terminal-editor-item-head {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.55rem;
}

.multi-terminal-name-input {
  flex: 1;
  min-width: 0;
}

.multi-terminal-remove-btn {
  flex-shrink: 0;
  padding: 0.45rem 0.7rem;
}

.multi-terminal-command-input {
  width: 100%;
  min-height: 3rem;
  resize: vertical;
  padding: 0.5rem;
}

.workflow-select {
  position: relative;
}

.workflow-select-trigger {
  display: grid;
  grid-template-columns: 1fr auto auto;
  align-items: center;
  gap: 0.75rem;
  width: 100%;
  min-height: 3.15rem;
  padding: 0.62rem 0.75rem 0.62rem 0.95rem;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: linear-gradient(145deg, rgba(255, 255, 255, 0.92), rgba(250, 246, 239, 0.76));
  color: var(--text-secondary);
  text-align: left;
  box-shadow: var(--shadow-raised-sm);
}

.workflow-select-trigger:hover:not(:disabled),
.workflow-select.open .workflow-select-trigger {
  border-color: rgba(184, 149, 106, 0.4);
  background: linear-gradient(145deg, #fffdf9, #f7efe5);
  color: var(--text-secondary);
}

.workflow-select-value {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.workflow-select-value strong,
.workflow-select-value span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-select-value strong {
  color: var(--text);
  font-size: 15.5px;
  font-weight: 800;
}

.workflow-select-value span {
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 650;
}

.workflow-select-chevron {
  width: 1rem;
  height: 1rem;
  color: var(--text-faint);
  transition: transform 0.16s ease;
}

.workflow-select.open .workflow-select-chevron {
  transform: rotate(180deg);
}

.workflow-picker-options {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 0.45rem);
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 0.38rem;
  max-height: 16.8rem;
  padding: 0.42rem;
  overflow: auto;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 16px;
  background: rgba(255, 252, 247, 0.98);
  box-shadow: 0 16px 38px rgba(65, 50, 35, 0.16);
  backdrop-filter: blur(10px);
}

.workflow-picker-option {
  display: grid;
  grid-template-columns: 1.1rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5rem;
  min-height: 2.72rem;
  padding: 0.46rem 0.54rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: linear-gradient(145deg, rgba(255, 255, 255, 0.88), rgba(250, 246, 239, 0.78));
  color: var(--text-secondary);
  text-align: left;
  box-shadow: var(--shadow-raised-sm);
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    transform 0.16s ease;
}

.workflow-picker-option:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.35);
  background: linear-gradient(145deg, #fffdf9, #f7efe5);
  color: var(--text-secondary);
  box-shadow: 0 8px 18px rgba(65, 50, 35, 0.08);
}

.workflow-picker-option.active {
  border-color: rgba(184, 149, 106, 0.55);
  background: linear-gradient(145deg, #fff8ef 0%, #f1dfc7 100%);
  box-shadow: var(--shadow-inset-sm);
}

.workflow-picker-mark {
  display: grid;
  place-items: center;
  width: 1.05rem;
  height: 1.05rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: transparent;
}

.workflow-picker-mark svg {
  width: 0.75rem;
  height: 0.75rem;
}

.workflow-picker-option.active .workflow-picker-mark {
  border-color: var(--primary);
  background: var(--primary);
  color: #fff;
}

.workflow-picker-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
}

.workflow-picker-main strong,
.workflow-picker-main span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-picker-main strong {
  color: var(--text);
  font-size: 14px;
  font-weight: 800;
}

.workflow-picker-main span {
  display: -webkit-box;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 650;
  line-height: 1.24;
  white-space: normal;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
}

.workflow-picker-version {
  flex-shrink: 0;
  padding: 0.12rem 0.34rem;
  border: 1px solid rgba(184, 149, 106, 0.25);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary-hover);
  font-size: 10.5px;
  font-weight: 800;
}

.workflow-picker-empty {
  padding: 0.95rem 1rem;
  border: 1px dashed rgba(184, 149, 106, 0.28);
  border-radius: 16px;
  background: rgba(250, 246, 239, 0.58);
  color: var(--text-faint);
  font-size: 14.5px;
}

.workflow-input-field {
  gap: 0.5rem;
  padding: 0.75rem 0.85rem;
  border: 1px dashed rgba(184, 149, 106, 0.28);
  border-radius: 16px;
  background: rgba(250, 246, 239, 0.42);
}

.workflow-input-toggle span {
  color: var(--text);
  font-size: 14px;
  font-weight: 800;
}

.workflow-input-hint {
  margin: 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.5;
}

/* 引用参数编辑框：复用 WorkflowParameterEditor（Monaco），这里只把外观对齐本表单 */
.workflow-input-field :deep(.workflow-parameter-editor) {
  border-radius: 12px;
  background: var(--surface);
}

.workflow-input-field :deep(.monaco-editor),
.workflow-input-field :deep(.monaco-editor-background),
.workflow-input-field :deep(.monaco-editor .margin) {
  background: var(--surface) !important;
}

.workflow-input-error {
  margin: 0;
  color: var(--danger);
  font-size: 12.5px;
  font-weight: 700;
}

.workflow-input-declared {
  border-top: 1px dashed rgba(184, 149, 106, 0.28);
  padding-top: 0.45rem;
}

.workflow-input-declared summary {
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.workflow-input-declared pre {
  margin: 0.45rem 0 0;
  padding: 0.6rem 0.7rem;
  max-height: 9rem;
  overflow: auto;
  border-radius: 10px;
  background: rgba(31, 29, 26, 0.04);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.workflow-input-view-field pre {
  margin: 0;
  padding: 0.55rem 0.65rem;
  max-height: 11rem;
  overflow: auto;
  border-radius: 10px;
  background: rgba(31, 29, 26, 0.04);
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  font-weight: 650;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.workflow-options-enter-active,
.workflow-options-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
  transform-origin: top center;
}

.workflow-options-enter-from,
.workflow-options-leave-to {
  opacity: 0;
  transform: translateY(-0.35rem) scaleY(0.96);
}

.preset-task-header {
  padding: 1rem 1.25rem;
}

.preset-task-header h2 {
  font-size: 16px;
}

.eyebrow {
  font-size: 11px;
}

.icon-close {
  width: 1.9rem;
  height: 1.9rem;
  font-size: 16px;
}

.preset-task-body {
  grid-template-columns: 280px 1fr;
}

.preset-task-list-panel {
  padding: 1rem 0.9rem;
}

.preset-task-list-head {
  margin-bottom: 0.75rem;
  font-size: 14.5px;
}

.mini-btn {
  padding: 0.3rem 0.58rem;
  font-size: 12px;
}

.preset-task-item {
  gap: 0.58rem;
  padding: 0.76rem 0.85rem;
  border-radius: 12px;
}

.preset-task-item-main {
  gap: 0.25rem;
}

.preset-task-list-run {
  padding: 0.32rem 0.54rem;
  font-size: 11px;
}

.preset-task-item + .preset-task-item {
  margin-top: 0.42rem;
}

.preset-task-item-title {
  font-size: 14.5px;
}

.preset-task-item-type,
.type-hint {
  font-size: 12.5px;
}

.preset-task-editor {
  padding: 1.05rem 1.25rem;
}

.preset-task-view-head h3 {
  font-size: 18px;
}

.task-type-badge {
  padding: 0.28rem 0.62rem;
  font-size: 12.5px;
}

.view-field {
  gap: 0.35rem;
  padding: 0.7rem 0.8rem;
  border-radius: 12px;
}

.view-field span {
  font-size: 12px;
}

.view-field strong,
.view-field p {
  font-size: 14.5px;
  line-height: 1.5;
}

.form-field {
  gap: 0.38rem;
  margin-bottom: 0.75rem;
  font-size: 13px;
}

.form-field input,
.form-field select,
.form-field textarea {
  font-size: 14px;
}

.form-field input,
.form-field select {
  height: 2.15rem;
  padding: 0 0.78rem;
}

.task-type-options {
  gap: 0.42rem;
}

.task-type-option {
  min-height: 3.45rem;
  gap: 0.18rem;
  padding: 0.58rem 0.65rem;
  border-radius: 12px;
}

.task-type-option-label {
  font-size: 13.5px;
}

.task-type-option-hint {
  font-size: 11px;
  line-height: 1.28;
}

.workflow-select-trigger {
  min-height: 2.8rem;
  padding: 0.5rem 0.65rem 0.5rem 0.8rem;
  border-radius: 14px;
}

.workflow-select-value strong,
.workflow-picker-main strong {
  font-size: 13.5px;
}

.workflow-select-value span,
.workflow-picker-main span {
  font-size: 10.5px;
}

.workflow-picker-option {
  min-height: 2.56rem;
  padding: 0.42rem 0.5rem;
  border-radius: 12px;
}

.workflow-picker-version {
  padding: 0.1rem 0.32rem;
  font-size: 10px;
}

.preview-btn {
  padding: 0.48rem 0.9rem;
  font-size: 14px;
}

.task-type-option-hint {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.35;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.preset-task-content {
  /* min-height: 220px; */
  max-height: 16rem;
  height: 16rem;
  padding: 0.9rem;
  resize: vertical;
  line-height: 1.6;
}

.markdown-editor-field {
  gap: 0.65rem;
}

.desc-editor-field {
  gap: 0.5rem;
}

.desc-editor-shell {
  min-height: 5rem;
}

.desc-source-editor {
  height: 100%;
  min-height: 4rem;
  max-height: 6rem;
  padding: 0.9rem;
}

.desc-preview-pane {
  min-height: 5rem;
  max-height: 8rem;
}

.desc-view-field {
  min-height: auto;
}

.desc-markdown-preview {
  min-height: auto;
}

.markdown-editor-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
}

.markdown-editor-head > span {
  padding-top: 0.4rem;
}

.markdown-mode-tabs {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.45rem;
}

.markdown-mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  min-height: 2.1rem;
  padding: 0 0.7rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 800;
  box-shadow: var(--shadow-raised-sm);
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}

.markdown-mode-tab:hover,
.markdown-mode-tab.active {
  border-color: rgba(50, 125, 228, 0.28);
  background: rgba(50, 125, 228, 0.08);
  color: #2f76d2;
}

.markdown-mode-tab.active {
  box-shadow: var(--shadow-inset-sm);
}

.markdown-mode-tab svg {
  width: 1rem;
  height: 1rem;
  flex-shrink: 0;
}

.markdown-mode-on {
  margin-left: 0.2rem;
  color: #2f76d2;
  font-size: 11.5px;
  letter-spacing: 0.04em;
}

.markdown-editor-shell {
  display: grid;
  min-height: 10rem;
  gap: 0.75rem;
}

.markdown-editor-shell.mode-source,
.markdown-editor-shell.mode-preview {
  grid-template-columns: 1fr;
}

.markdown-editor-shell.mode-split {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.markdown-source-editor {
  height: 100%;
  min-height: 10rem;
}

.markdown-preview-pane {
  min-height: 10rem;
  max-height: 16rem;
  padding: 0.9rem;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: var(--shadow-inset-sm);
}

.markdown-edit-preview {
  font-size: 15px;
  font-weight: 500;
}

.markdown-preview-empty {
  color: var(--text-faint);
  font-size: 14.5px;
  font-weight: 700;
}

.preset-error {
  padding: 0.65rem 0.75rem;
  border-radius: var(--radius-md);
  background: rgba(185, 82, 82, 0.1);
  color: var(--danger);
  font-size: 14.5px;
}

.preset-task-actions {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding-top: 0.5rem;
}

.spacer {
  flex: 1;
}

.danger-text-btn {
  color: var(--danger);
  font-size: 15px;
}

.preview-btn {
  padding: 0.55rem 1.05rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  font-size: 15px;
  font-weight: 700;
}

.preview-btn-ghost {
  background: transparent;
}

.btn-primary {
  border-color: rgba(184, 149, 106, 0.36);
  background: var(--primary);
  color: #fff;
}

.btn-primary:hover:not(:disabled) {
  background: var(--primary-hover);
  color: #fff;
}

.silent-shell-dialog-layer {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(58, 54, 50, 0.18);
  backdrop-filter: blur(2px);
}

.silent-shell-dialog {
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: min(620px, 100%);
  padding: 1.1rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 22px;
  background: rgba(255, 252, 247, 0.98);
  box-shadow: var(--shadow-float);
}

.silent-shell-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.85rem;
  border-bottom: 1px solid var(--border);
}

.silent-shell-dialog-head h3 {
  margin: 0;
  color: var(--text);
  font-size: 17.5px;
}

.silent-shell-status {
  flex-shrink: 0;
  padding: 0.35rem 0.7rem;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 13px;
  font-weight: 800;
}

.silent-shell-status.success {
  background: var(--success-bg);
  color: var(--success-text);
}

.silent-shell-status.failed {
  background: var(--danger-light);
  color: var(--danger);
}

.silent-shell-status.running {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
}

.silent-shell-command,
.silent-shell-output {
  display: flex;
  min-height: 0;
  flex-direction: column;
  gap: 0.45rem;
  margin-top: 0.85rem;
}

.silent-shell-command span,
.silent-shell-output span {
  color: var(--text-faint);
  font-size: 13px;
  font-weight: 800;
}

.silent-shell-command pre,
.silent-shell-output pre {
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 14px;
  background: #1f1d1a;
  color: #f7efe5;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.6;
}

.silent-shell-command pre {
  max-height: 7rem;
  padding: 0.75rem 0.85rem;
}

.silent-shell-output {
  flex: 1;
}

.silent-shell-output pre {
  min-height: 12rem;
  max-height: 22rem;
  padding: 0.9rem;
}

.silent-shell-dialog-actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 0.9rem;
}

.markdown-preview-dialog-layer {
  position: absolute;
  inset: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(58, 54, 50, 0.18);
  backdrop-filter: blur(2px);
}

.markdown-preview-dialog {
  display: flex;
  flex-direction: column;
  width: min(760px, 100%);
  max-height: min(50rem, 80vh);
  padding: 1.1rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 22px;
  background: rgba(255, 252, 247, 0.98);
  box-shadow: var(--shadow-float);
}

.markdown-preview-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.85rem;
  border-bottom: 1px solid var(--border);
}

.markdown-preview-dialog-head h3 {
  margin: 0;
  color: var(--text);
  font-size: 17.5px;
}

.markdown-preview-dialog-body {
  flex: 1;
  min-height: 18rem;
  margin-top: 0.85rem;
  padding: 1rem;
  overflow: auto;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.74);
  box-shadow: var(--shadow-inset-sm);
}

.markdown-dialog-content {
  overflow: visible;
}

.markdown-preview-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
  padding-top: 0.9rem;
}

.workflow-run-dialog-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(58, 54, 50, 0.18);
  backdrop-filter: blur(2px);
}

.workflow-run-dialog {
  display: flex;
  flex-direction: column;
  width: min(620px, 100%);
  max-height: min(800px, 60vh);
  padding: 1.1rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 22px;
  background: rgba(255, 252, 247, 0.96);
  box-shadow: var(--shadow-float);
}

.workflow-run-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.85rem;
  border-bottom: 1px solid var(--border);
}

.workflow-run-dialog-head h3 {
  margin: 0;
  color: var(--text);
  font-size: 17.5px;
}

.workflow-run-status {
  flex-shrink: 0;
  padding: 0.35rem 0.7rem;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 13px;
  font-weight: 800;
}

.workflow-run-status.completed {
  background: var(--success-bg);
  color: var(--success-text);
}

.workflow-run-status.failed,
.workflow-run-status.cancelled {
  background: var(--danger-light);
  color: var(--danger);
}

.workflow-run-current {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin: 0.85rem 0;
  padding: 0.8rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
}

.workflow-run-current span {
  color: var(--text-faint);
  font-size: 13px;
  font-weight: 700;
}

.workflow-run-current strong {
  color: var(--text);
  font-size: 15.5px;
}

.workflow-run-timeline {
  min-height: 160px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.1rem 0.15rem;
}

.workflow-run-empty {
  padding: 1.4rem;
  border-radius: 14px;
  background: var(--surface);
  color: var(--text-faint);
  text-align: center;
}

.workflow-run-node {
  display: grid;
  grid-template-columns: 0.8rem 1fr;
  gap: 0.6rem;
  padding: 0.75rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.76);
}

.workflow-run-node-dot {
  width: 0.58rem;
  height: 0.58rem;
  margin-top: 0.32rem;
  border-radius: 999px;
  background: var(--text-faint);
}

.workflow-run-node.running .workflow-run-node-dot {
  background: var(--primary);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.16);
}

.workflow-run-node.completed .workflow-run-node-dot {
  background: var(--success-text);
}

.workflow-run-node.failed .workflow-run-node-dot {
  background: var(--danger);
}

.workflow-run-node-body {
  min-width: 0;
}

.workflow-run-node-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--text);
  font-size: 14px;
}

.workflow-run-node-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-run-node-title span {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 700;
}

.workflow-run-node-output,
.workflow-run-node-error {
  max-height: 120px;
  margin: 0.55rem 0 0;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  line-height: 1.55;
}

.workflow-run-node-error,
.workflow-run-error {
  color: var(--danger);
}

.workflow-run-error {
  margin-top: 0.7rem;
  padding: 0.65rem 0.75rem;
  border-radius: 12px;
  background: var(--danger-light);
  font-weight: 700;
}

.workflow-run-dialog-actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 0.9rem;
}

.preset-task-header {
  padding: 0.95rem 1.2rem;
}

.preset-task-header h2 {
  font-size: 16px;
}

.eyebrow {
  font-size: 11px;
}

.icon-close {
  width: 1.9rem;
  height: 1.9rem;
  font-size: 16px;
}

.preset-task-body {
  grid-template-columns: 270px 1fr;
}

.preset-task-list-panel,
.preset-task-editor {
  padding: 1rem;
}

.preset-task-list-head {
  margin-bottom: 0.7rem;
  font-size: 14.5px;
}

.mini-btn {
  padding: 0.3rem 0.58rem;
  font-size: 12px;
}

.preset-task-item {
  gap: 0.52rem;
  padding: 0.72rem 0.82rem;
  border-radius: 12px;
}

.preset-task-item-main {
  gap: 0.24rem;
}

.preset-task-list-run {
  padding: 0.3rem 0.52rem;
  font-size: 11px;
}

.preset-task-item + .preset-task-item {
  margin-top: 0.42rem;
}

.preset-task-item-title {
  font-size: 14.5px;
}

.preset-task-item-type,
.type-hint {
  font-size: 12.5px;
}

.preset-task-view-head {
  margin-bottom: 0.62rem;
}

.preset-task-view-head h3 {
  font-size: 17.5px;
}

.task-type-badge {
  padding: 0.28rem 0.62rem;
  font-size: 12.5px;
}

.preset-task-view-grid {
  gap: 0.62rem;
  margin-bottom: 0.65rem;
}

.view-field {
  gap: 0.35rem;
  padding: 0.68rem 0.78rem;
  border-radius: 12px;
}

.view-field span {
  font-size: 12px;
}

.view-field strong,
.view-field p {
  font-size: 14px;
  line-height: 1.48;
}

.form-field {
  gap: 0.36rem;
  margin-bottom: 0.72rem;
  font-size: 13px;
}

.form-field input,
.form-field select,
.form-field textarea {
  font-size: 14px;
}

.form-field input,
.form-field select {
  height: 2.12rem;
  padding: 0 0.75rem;
}

.task-type-field {
  margin-bottom: 0.78rem;
}

.task-type-options {
  gap: 0.4rem;
}

.task-type-option {
  min-height: 3.25rem;
  gap: 0.16rem;
  padding: 0.52rem 0.62rem;
  border-radius: 12px;
}

.task-type-option-label {
  font-size: 13px;
}

.task-type-option-hint {
  font-size: 10.5px;
  line-height: 1.24;
}

.workflow-select-trigger {
  min-height: 2.72rem;
  padding: 0.48rem 0.62rem 0.48rem 0.76rem;
  border-radius: 13px;
}

.workflow-select-value strong,
.workflow-picker-main strong {
  font-size: 13px;
}

.workflow-select-value span,
.workflow-picker-main span {
  font-size: 10px;
}

.workflow-picker-option {
  min-height: 2.48rem;
  padding: 0.4rem 0.48rem;
  border-radius: 12px;
}

.workflow-picker-mark {
  width: 1rem;
  height: 1rem;
}

.workflow-picker-version {
  padding: 0.1rem 0.3rem;
  font-size: 10px;
}

.markdown-editor-field {
  gap: 0.5rem;
}

.desc-editor-shell {
  min-height: 4rem;
}

.desc-preview-pane {
  min-height: 4rem;
  max-height: 6rem;
}

.markdown-mode-tabs {
  gap: 0.36rem;
}

.markdown-mode-tab {
  min-height: 2rem;
  padding: 0.36rem 0.62rem;
  font-size: 12.5px;
}

.preset-task-actions {
  gap: 0.48rem;
  padding-top: 0.4rem;
}

.danger-text-btn {
  font-size: 13.5px;
}

.preview-btn {
  padding: 0.46rem 0.86rem;
  font-size: 13.5px;
}

.preset-editor-switch-enter-active,
.preset-editor-switch-leave-active {
  transition: none;
}

.preset-editor-switch-enter-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.preset-editor-switch-enter-from {
  opacity: 0;
  transform: translateY(0.45rem) scale(0.992);
}

.preset-editor-switch-leave-to {
  opacity: 0;
  transform: none;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.18s ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

@media (max-width: 860px) {
  .preset-task-body,
  .form-grid,
  .task-type-options {
    grid-template-columns: 1fr;
  }

  .workflow-picker-options {
    grid-template-columns: 1fr;
  }

  .preset-task-list-panel {
    border-right: 0;
    border-bottom: 1px solid var(--border);
    max-height: 220px;
  }

  .preset-task-list-scroll {
    overflow: auto;
  }
}
</style>

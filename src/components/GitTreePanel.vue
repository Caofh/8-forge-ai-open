<script setup lang="ts">
/* eslint-disable @intlify/vue-i18n/no-raw-text */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  toRaw,
} from "vue";
import { bridge } from "@/bridge";
import { sleep } from "@/utils/async";
import { usePlatformCapabilities } from "@/composables/usePlatformCapabilities";
import GitTreeBranchTree from "./GitTreeBranchTree.vue";
import cursorIcon from "@/assets/images/project-open-apps/cursor.png";
import finderIcon from "@/assets/images/project-open-apps/finder.png";
import itermIcon from "@/assets/images/project-open-apps/iterm.png";
import terminalIcon from "@/assets/images/project-open-apps/terminal.png";
import vscodeIcon from "@/assets/images/project-open-apps/vscode.png";
import xcodeIcon from "@/assets/images/project-open-apps/xcode.png";
import type {
  GitTreeBranchNode,
  GitTreeCommit,
  GitTreeCommitDetail,
  GitTreeCommitMark,
  GitTreeCommitParentInfo,
  GitTreeCommitterIdentity,
  GitTreeData,
  GitTreeFileChange,
  GitTreeProjectSummary,
  GitTreeStashItem,
  GitTreeWorkspaceFile,
  ProjectGroup,
} from "@shared/agents/types";
import type { AgentGenerateGitCommitOptions } from "@shared/bridge/ipc";
import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";

const props = defineProps<{
  projects: GitTreeProjectSummary[];
  /** 用户自定义项目分组：与 agent 模块左侧项目列表共用同一份数据 */
  groups?: ProjectGroup[];
}>();

const { t, tm, locale } = useI18n({ useScope: "global" });
const toast = useToast();
const emit = defineEmits<{
  (e: "git-tree-projects-changed"): void;
}>();
function gt(key: string, params?: Record<string, unknown>) {
  return t(`gitTree.${key}`, params ?? {});
}
const commitFilterWeekdays = computed(() => {
  const weekdays = tm("gitTree.filters.weekdays");
  return Array.isArray(weekdays) ? (weekdays as unknown[]).map(String) : [];
});

const tableLoadingAllow = ref(true);

const activeProjectId = ref("");
const loading = ref(false);
const detailLoading = ref(false);
const projectRefreshing = ref(false);
const fetchingProject = ref(false);
const creatingProject = ref(false);
const error = ref("");
const query = ref("");
const branchFilterQuery = ref("");
const data = ref<GitTreeData | null>(null);
const commitDetailCache = ref<Record<string, GitTreeCommitDetail>>({});
const commitFilesCache = ref<Record<string, GitTreeFileChange[]>>({});
const commitPatchCache = ref<
  Record<string, { filePath: string; patch: string }>
>({});
const selectedCommitHash = ref("");
const selectedFilePath = ref("");
const selectedBranchName = ref("");
const selectedLogBranch = ref("");
const commitFilterDescription = ref("");
const commitFilterShortHash = ref("");
const commitFilterAuthor = ref("");
const commitFilterDate = ref("");
const commitFilterDatePickerOpen = ref(false);
const commitFilterDatePickerMonth = ref("");
const branchScopeMenuOpen = ref(false);
const branchScopeSearch = ref("");
const branchScopeButtonRef = ref<HTMLElement | null>(null);
const branchScopeMenuRef = ref<HTMLElement | null>(null);
const branchScopeSearchInputRef = ref<HTMLInputElement | null>(null);
const commitDetailRequestSeq = ref(0);
const gitTreeRequestSeq = ref(0);
const commitDetailLoadingCount = ref(0);
// 项目切换时用于中止当前这一代 git-tree 请求：
// 未完成的请求会立刻以 AbortError 失败（不再回填旧项目数据、也不再阻塞界面），
// 同时通知主进程中断 nodegit worker 中仍在执行的读取。
let gitTreeAbortController = new AbortController();
// 中止代号：每次切换项目自增一次。
// 那些不方便用 requestSeq 表达的加载流程（stash / 工作区状态 / 详情弹窗等）
// 在发起时记下代号，回包时若代号已变，则视为已取消，既不回填数据也不展示错误。
const gitTreeAbortTick = ref(0);
const branchSelectTimer = ref<number | null>(null);
const branchSingleClickDelayMs = 0;
const commitCardExpanded = ref(false);
const initialLoading = ref(true);
const openBranches = ref<Record<string, boolean>>({});
const remoteOpenBranches = ref<Record<string, boolean>>({});
const localBranchUpstreams = ref<Record<string, string>>({});
const localBranchDivergences = ref<Record<string, BranchDivergence>>({});
const localBranchUpstreamSeq = ref(0);
const localBranchSectionOpen = ref(true);
const remoteBranchSectionOpen = ref(true);
const projectSummaries = ref<GitTreeProjectSummary[]>([]);
const projectRepoState = ref<Record<string, boolean | undefined>>({});
const projectRepoCheckingState = ref<Record<string, boolean>>({});
const projectRepoCheckSeq = ref(0);
const gitTreeShellRef = ref<HTMLElement | null>(null);
const gitTreeMainRef = ref<HTMLElement | null>(null);
const gitTreeNavRef = ref<HTMLElement | null>(null);
const gitTreeContentRef = ref<HTMLElement | null>(null);
const detailSplitRef = ref<HTMLElement | null>(null);
const workspaceStatusSplitRef = ref<HTMLElement | null>(null);
const workspaceStagingListRef = ref<HTMLElement | null>(null);
const gitTreeSearchSplitRef = ref<HTMLElement | null>(null);
const projectPaneWidth = ref(280);
const navWidth = ref(320);
const detailHeight = ref(420);
const detailFileWidth = ref(240);
const workspaceStatusFileWidth = ref(320);
const workspaceStagingTopHeight = ref(180);
const gitTreeSearchResultWidth = ref(280);
const gitTreeSearchFileWidth = ref(280);
const gitTreeSearchResizeState = ref({
  resultWidth: gitTreeSearchResultWidth.value,
  fileWidth: gitTreeSearchFileWidth.value,
});
const isResizingProjectPane = ref(false);
const isResizingNav = ref(false);
const isResizingDetail = ref(false);
const isResizingDetailFile = ref(false);
const isResizingWorkspaceStatus = ref(false);
const isResizingWorkspaceStaging = ref(false);
const isResizingGitTreeSearchResult = ref(false);
const isResizingGitTreeSearchFile = ref(false);
const selectedFilesShow = ref(true);
const selectedFilePathShow = ref(true);
const branchSwitchDialog = ref({
  visible: false,
  title: gt("dialogs.branchSwitchFailed"),
  command: "",
  message: "",
});
const branchSwitching = ref(false);
const branchSwitchingName = ref("");
const branchContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  branch: "",
  type: "section" as "section" | "local" | "remote",
});
const branchRenameDialog = ref({
  visible: false,
  oldBranch: "",
  newBranch: "",
  message: "",
});
const branchRenameLoading = ref(false);
const fetchGitTreeDialog = ref({
  visible: false,
  status: "loading" as "loading" | "success" | "error",
  title: gt("dialogs.fetchLoadingTitle"),
  message: gt("dialogs.fetchLoadingMessage"),
});
const fetchGitTreeDialogTimer = ref<number | null>(null);
const fetchGitTreeDialogClosedByUser = ref(false);
const workspaceStatusAutoRefreshTimer = ref<number | null>(null);
const remoteGitTreeFetchTimer = ref<number | null>(null);
let workspaceStatusRefreshPending = false;
const pullGitTreeDialog = ref({
  visible: false,
  remote: "origin",
  remoteBranch: "",
  localBranch: "",
  message: "",
});
const pullGitTreeDialogTimer = ref<number | null>(null);
// 拉取任务的运行代号：用户点「关闭」结束拉取任务时自增，
// 让仍在途的那次 confirmPullGitTree 直接作废（不回填结果、不展示错误、不做收尾刷新）。
let pullGitTreeRunSeq = 0;
const pullRemoteMenuOpen = ref(false);
const pullRemoteSelectRef = ref<HTMLElement | null>(null);
const pushGitTreeDialog = ref({
  visible: false,
  remote: "origin",
  branches: [] as string[],
  selectedBranches: {} as Record<string, boolean>,
  branchUpstreams: {} as Record<string, string>,
  message: "",
});
const pushGitTreeDialogTimer = ref<number | null>(null);
const pushBranchTableRef = ref<HTMLElement | null>(null);
const mergeGitTreeDialog = ref({
  visible: false,
  activeTab: "version" as "branch" | "version",
  sourceBranch: "",
  sourceCommit: "",
  branches: [] as string[],
  commits: [] as GitTreeCommit[],
  message: "",
  errorHint: "",
});
const mergeGitTreeDialogTimer = ref<number | null>(null);
const pullRemoteBranchSearch = ref("");
const pullRemoteBranchMenuOpen = ref(false);
const pullRemoteBranchSelectRef = ref<HTMLElement | null>(null);
const pullRemoteBranchSearchInputRef = ref<HTMLInputElement | null>(null);
const mergeGitTreeDialogSearch = ref("");
const mergeGitTreeDialogMenuOpen = ref(false);
const mergeGitTreeDialogSelectRef = ref<HTMLElement | null>(null);
const mergeGitTreeDialogSearchInputRef = ref<HTMLInputElement | null>(null);
const mergeVersionBranchFilter = ref("");
const mergeVersionBranchMenuOpen = ref(false);
const mergeVersionBranchSearch = ref("");
const mergeVersionBranchSelectRef = ref<HTMLElement | null>(null);
const mergeVersionBranchSearchInputRef = ref<HTMLInputElement | null>(null);
const mergeVersionCommitListRef = ref<HTMLElement | null>(null);
const mergeVersionHashSearch = ref("");
const mergeVersionHashSearchLoading = ref(false);
const branchManageDialog = ref({
  visible: false,
  activeTab: "create" as "create" | "delete",
  newBranchName: "",
  checkoutNewBranch: true,
  selectedDeleteBranches: {} as Record<string, boolean>,
  message: "",
});
const branchManageDialogTimer = ref<number | null>(null);
// const gitTreeOperationDialogAutoCloseDelayMs = 500;
const gitTreeOperationDialogAutoCloseDelayMs = 0;
const branchManageDialogLoading = ref(false);
const remoteBranchCheckoutDialog = ref({
  visible: false,
  remoteBranch: "",
  newBranchName: "",
  trackRemote: true,
  remote: "origin",
  message: "",
});
const remoteBranchCheckoutDialogTimer = ref<number | null>(null);
const remoteBranchCheckoutLoading = ref(false);
const trackRemoteBranchDialog = ref({
  visible: false,
  x: 0,
  y: 0,
  branch: "",
  currentUpstream: "",
  remote: "origin",
  message: "",
});
const trackRemoteBranchDialogTimer = ref<number | null>(null);
const trackRemoteBranchDialogLoading = ref(false);
const trackRemoteBranchSearch = ref("");
const trackRemoteBranchPanelRef = ref<HTMLElement | null>(null);
const trackRemoteBranchSearchInputRef = ref<HTMLInputElement | null>(null);
const trackRemoteBranchListRef = ref<HTMLElement | null>(null);
const branchDeleteConfirmDialog = ref({
  visible: false,
  // 支持一次删除多个分支：弹窗里带的是完整的目标列表，确认后逐个删除。
  branches: [] as DeletableBranchItem[],
  force: true,
  deleteRemote: true,
  message: "",
});
const branchDeleteConfirmLoading = ref(false);
const pullGitTreeDialogLoading = ref(false);
const pushGitTreeDialogLoading = ref(false);
const mergeGitTreeDialogLoading = ref(false);
const mergeVersionCommitListLoading = ref(false);
const activeWorkspaceTab = ref<"history" | "status" | "search" | "stash">(
  "history",
);
type GitTreeSearchField =
  | "all"
  | "message"
  | "sha"
  | "branch"
  | "path"
  | "content"
  | "author";
type GitTreeSearchSnippet = {
  filePath: string;
  type: "path" | "content";
  text: string;
};
type GitTreeSearchResult = GitTreeCommit & {
  matchedFields: string[];
  matchedFiles: GitTreeFileChange[];
  snippets: GitTreeSearchSnippet[];
};
const gitTreeSearchQuery = ref("");
const gitTreeSearchField = ref<GitTreeSearchField>("message");
const gitTreeSearchRemoteScope = ref("remote-all");
const gitTreeSearchDateFrom = ref("");
const gitTreeSearchDateTo = ref("");
const gitTreeSearchLoading = ref(false);
const gitTreeSearchMessage = ref("");
const gitTreeSearchResults = ref<GitTreeSearchResult[]>([]);
const selectedSearchCommitHash = ref("");
const selectedSearchFilePath = ref("");
const searchSelectedCommitFiles = ref<GitTreeFileChange[]>([]);
const searchSelectedFilePatch = ref("");
const searchDetailLoading = ref(false);
const gitTreeSearchSeq = ref(0);
const gitTreeSearchCommitContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  hash: "",
});
const gitLogCommitContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  hash: "",
  shortHash: "",
  subject: "",
});
const commitAnalysisDialog = ref({
  visible: false,
  loading: false,
  message: "",
  commit: null as GitTreeCommit | null,
  isMerge: false,
  localBranches: [] as string[],
  remoteBranches: [] as string[],
  parents: [] as string[],
  mergeBaseHash: "",
  mergeBaseShortHash: "",
  mergeBaseSubject: "",
  mergeBaseBranches: [] as string[],
  parentInfo: [] as GitTreeCommitParentInfo[],
});
const workspaceStatusLoading = ref(false);
const workspaceStatusFiles = ref<GitTreeWorkspaceFile[]>([]);
const workspaceStatusFileTypeFilter = ref("all");
const workspaceStatusTypeFilterMenuOpen = ref(false);
const workspaceStatusTypeFilterButtonRef = ref<HTMLElement | null>(null);
const workspaceStatusTypeFilterMenuRef = ref<HTMLElement | null>(null);
const selectedWorkspaceFilePath = ref("");
const selectedWorkspaceFilePaths = ref<Record<string, boolean>>({});
const workspacePatchLoading = ref(false);
const workspacePatch = ref("");
const workspaceCommitter = ref<GitTreeCommitterIdentity | null>(null);
const workspaceMergeMessage = ref("");
const workspaceCommitMessage = ref("");
const workspaceCommitLoading = ref(false);
const workspaceCommitGenerating = ref(false);
const workspaceCommitMessageText = ref("");
type WorkspaceCommitPrefix = NonNullable<
  AgentGenerateGitCommitOptions["prefix"]
>;
type WorkspaceCommitLanguage = NonNullable<
  AgentGenerateGitCommitOptions["language"]
>;
const workspaceCommitPrefixValues = [
  "auto",
  "feat",
  "fix",
  "refactor",
  "style",
  "docs",
  "test",
  "chore",
] as const satisfies readonly WorkspaceCommitPrefix[];
const workspaceCommitLanguageValues = [
  "zh-CN",
  "en",
  "auto",
] as const satisfies readonly WorkspaceCommitLanguage[];
const workspaceCommitPrefixFallback: WorkspaceCommitPrefix = "auto";
const workspaceCommitLanguageFallback: WorkspaceCommitLanguage = "zh-CN";
const workspaceCommitPreferenceStorageKeyPrefix =
  "8-forge-ai.gitTree.workspaceCommit.project";
type WorkspaceCommitPreferenceType = "prefix" | "language";
function readWorkspaceCommitPreference<T extends string>(
  key: string,
  options: readonly T[],
  fallback: T,
) {
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.localStorage.getItem(key);
    return stored && options.includes(stored as T) ? (stored as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeWorkspaceCommitPreference(key: string, value: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // localStorage 不可用时静默降级为本次会话配置。
  }
}
function workspaceCommitPreferenceProjectScope(
  projectId = activeProjectId.value,
) {
  const project = sourceProjects.value.find(
    (item) => item.projectId === projectId,
  );
  return (project?.rootPath || projectId || "").trim();
}
function workspaceCommitPreferenceStorageKey(
  projectId: string,
  type: WorkspaceCommitPreferenceType,
) {
  return `${workspaceCommitPreferenceStorageKeyPrefix}.${encodeURIComponent(
    workspaceCommitPreferenceProjectScope(projectId),
  )}.${type}`;
}
function readProjectWorkspaceCommitPreference<T extends string>(
  projectId: string,
  type: WorkspaceCommitPreferenceType,
  options: readonly T[],
  fallback: T,
) {
  if (!workspaceCommitPreferenceProjectScope(projectId)) return fallback;
  return readWorkspaceCommitPreference(
    workspaceCommitPreferenceStorageKey(projectId, type),
    options,
    fallback,
  );
}
const workspaceCommitPrefix = ref<WorkspaceCommitPrefix>(
  workspaceCommitPrefixFallback,
);
const workspaceCommitLanguage = ref<WorkspaceCommitLanguage>(
  workspaceCommitLanguageFallback,
);
function loadWorkspaceCommitPreferences(projectId = activeProjectId.value) {
  workspaceCommitPrefix.value = readProjectWorkspaceCommitPreference(
    projectId,
    "prefix",
    workspaceCommitPrefixValues,
    workspaceCommitPrefixFallback,
  );
  workspaceCommitLanguage.value = readProjectWorkspaceCommitPreference(
    projectId,
    "language",
    workspaceCommitLanguageValues,
    workspaceCommitLanguageFallback,
  );
}
function writeProjectWorkspaceCommitPreference(
  type: WorkspaceCommitPreferenceType,
  value: string,
  projectId = activeProjectId.value,
) {
  if (!workspaceCommitPreferenceProjectScope(projectId)) return;
  writeWorkspaceCommitPreference(
    workspaceCommitPreferenceStorageKey(projectId, type),
    value,
  );
}
const workspaceCommitAiMenuOpen = ref(false);
const workspaceCommitAiMenuButtonRef = ref<HTMLElement | null>(null);
const workspaceCommitAiMenuRef = ref<HTMLElement | null>(null);
const workspaceCommitShouldPush = ref(false);
const workspaceCommitAmend = ref(false);
const workspaceCommitBypassHooks = ref(false);
const workspaceCommitOptionsOpen = ref(false);
const workspaceFileContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  filePath: "",
});
const fileOpenMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  filePath: "",
});
const fileOpenMenuStyle = computed(() => ({
  left: `${fileOpenMenu.value.x}px`,
  top: `${fileOpenMenu.value.y}px`,
}));
const diffContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  filePath: "",
  line: 1,
});
const diffContextMenuStyle = computed(() => ({
  left: `${diffContextMenu.value.x}px`,
  top: `${diffContextMenu.value.y}px`,
}));
const workspaceFileActionLoading = ref(false);
const workspaceHunkActionLoading = ref("");
const workspaceHunkDiscardConfirmDialog = ref({
  visible: false,
  hunkPatch: "",
  hunkKey: "",
});
type WorkspaceStagingViewMode = "flat" | "split";
const workspaceStagingViewMode = ref<WorkspaceStagingViewMode>("flat");
const workspaceStagingViewMenuOpen = ref(false);
const workspaceStagingViewButtonRef = ref<HTMLElement | null>(null);
const workspaceStagingViewMenuRef = ref<HTMLElement | null>(null);
const workspaceBulkActionMenuOpen = ref(false);
const workspaceBulkActionButtonRef = ref<HTMLElement | null>(null);
const workspaceBulkActionMenuRef = ref<HTMLElement | null>(null);
const workspaceBulkActionConfirmDialog = ref({
  visible: false,
  action: "discard" as "discard" | "remove",
  filePaths: [] as string[],
});
const workspaceDiscardAllConfirmDialog = ref({
  visible: false,
});
const workspaceDiscardAllLoading = ref(false);
const workspaceFileActionConfirmDialog = ref({
  visible: false,
  action: "discard" as "discard" | "remove",
  filePath: "",
});
const stashItems = ref<GitTreeStashItem[]>([]);
const selectedStashRef = ref("");
const selectedStashPatch = ref("");
const stashLoading = ref(false);
const stashOperationLoading = ref(false);
const stashContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  ref: "",
});
/**
 * 左侧项目列表右键菜单。
 * 目前只有一个功能「使用 SourceTree 打开」，后续新增项目级操作都挂在这里。
 * 保存 rootPath 而不是依赖 activeProject：右键的项目不一定就是当前选中的项目。
 */
const projectContextMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  projectId: "",
  rootPath: "",
});
const stashCreateDialog = ref({
  visible: false,
  message: "",
  status: "",
});
const stashApplyDialog = ref({
  visible: false,
  ref: "",
  dropAfterApply: true,
  status: "",
});
const stashDropDialog = ref({
  visible: false,
  ref: "",
  status: "",
});
const commitLogPage = ref(1);
const commitLogHasMore = ref(false);
const commitLogHasMoreBefore = ref(false);
const commitLogWindowStartIndex = ref(0);
const commitLogWindowEndIndex = ref(0);
const commitLogLoadingMore = ref(false);
const commitLogLoadingDirection = ref<"" | "before" | "after">("");
const commitLogLoadingContent = ref(false);
const commitLogObserver = ref<IntersectionObserver | null>(null);
const gitLogTableRef = ref<HTMLElement | null>(null);
const commitLogBottomSentinelRef = ref<HTMLElement | null>(null);
const commitRowRefs = ref<Record<string, HTMLElement | null>>({});
const gitLogVirtualScrollTop = ref(0);
const gitLogVirtualClientHeight = ref(0);
const gitLogVirtualOverscan = 18;
const commitLogBranchContextRealCount = 10;
const pendingCurrentBranchScrollProjectId = ref("");
const commitLogBranchLoading = ref(false);
const commitLogBranchLoadSeq = ref(0);
const commitScrollInProgress = ref(false);
const commitScrollTimer = ref<number | null>(null);
const commitLogFlashHash = ref("");
const commitLogFlashTimer = ref<number | null>(null);
const historyScrollPositions = ref<Record<string, number>>({});

// ===== 打标（commit marks）=====
const commitMarkColorOptions = [
  "#e63946",
  "#f77f00",
  "#fcbf49",
  "#2ecc71",
  "#2a9d8f",
  "#3a86ff",
  "#ff6b6b",
  "#8e44ad",
  "#00b4d8",
  "#ffb703",
  "#f72585",
  "#8338ec",
];
const commitMarks = ref<GitTreeCommitMark[]>([]);
const commitMarksMap = computed<Record<string, GitTreeCommitMark>>(() => {
  const map: Record<string, GitTreeCommitMark> = {};
  for (const mark of commitMarks.value) {
    map[mark.commitHash] = mark;
  }
  return map;
});
const commitMarkListDialog = ref({
  visible: false,
  loading: false,
});
const commitMarkCreateDialog = ref({
  visible: false,
  loading: false,
  targetHash: "",
  color: "",
  remark: "",
  message: "",
});
const commitMarkFilter = ref("");

function markColorOf(hash: string) {
  return commitMarksMap.value[hash]?.color ?? "";
}

// 当前右键菜单所对应的 commit 是否已被打标（已打标时「打标」选项不可点击）。
const gitLogContextMenuCommitMarked = computed(
  () => Boolean(commitMarksMap.value[gitLogCommitContextMenu.value.hash]),
);

function commitSubjectOf(hash: string) {
  const commit = realGitTreeCommits(data.value?.commits ?? []).find(
    (item) => item.hash === hash,
  );
  return commit?.subject || hash.slice(0, 8);
}

async function loadCommitMarks(projectId = activeProjectId.value) {
  if (!projectId) return;
  const abortTick = beginGitTreeAbortScope();
  try {
    const marks = await bridge.agent.listGitTreeCommitMarks(projectId);
    // 期间若已切换项目：丢弃旧项目的标记列表，避免覆盖新项目刚加载的标记。
    if (isGitTreeAborted(abortTick) || activeProjectId.value !== projectId) return;
    commitMarks.value = marks;
  } catch {
    if (isGitTreeAborted(abortTick) || activeProjectId.value !== projectId) return;
    commitMarks.value = [];
  }
}

function displayCommitMarkList() {
  if (!activeProjectId.value) return;
  commitMarkFilter.value = "";
  commitMarkListDialog.value.visible = true;
  void loadCommitMarks();
}

function closeCommitMarkListDialog() {
  if (commitMarkListDialog.value.loading) return;
  commitMarkListDialog.value.visible = false;
}

const filteredCommitMarks = computed(() => {
  const keyword = commitMarkFilter.value.trim().toLowerCase();
  if (!keyword) return commitMarks.value;
  return commitMarks.value.filter((mark) => {
    const commit = realGitTreeCommits(data.value?.commits ?? []).find(
      (item) => item.hash === mark.commitHash,
    );
    const subject = commit?.subject?.toLowerCase() ?? "";
    const shortHash = commit?.shortHash?.toLowerCase() ?? "";
    const remark = (mark.remark ?? "").toLowerCase();
    return (
      subject.includes(keyword) ||
      shortHash.includes(keyword) ||
      remark.includes(keyword) ||
      mark.commitHash.toLowerCase().includes(keyword)
    );
  });
});

async function deleteCommitMark(mark: GitTreeCommitMark) {
  if (!activeProjectId.value || !mark.id) return;
  try {
    await bridge.agent.deleteGitTreeCommitMark(activeProjectId.value, mark.id);
    commitMarks.value = commitMarks.value.filter((item) => item.id !== mark.id);
  } catch (e) {
    // 删除失败时静默忽略，保持列表原样
    const message = e instanceof Error ? e.message : String(e);
    void message;
  }
}

// 跳转到标记对应的 commit：若已加载则平滑滚动定位，否则重新加载该 commit 前后各 50 条并居中。
async function jumpToCommitMark(mark: GitTreeCommitMark) {
  if (!activeProjectId.value || !mark.commitHash) return;
  closeCommitMarkListDialog();
  await scrollToLoadedCommitOrReload(mark.commitHash);
}

async function openCommitMarkCreateDialog(targetHash?: string) {
  if (!activeProjectId.value) return;
  // 默认取目标（右键选中的）commit，否则取当前选中 commit 的短 hash 填入输入框
  // （后端会解析为完整 hash）。
  const commits = realGitTreeCommits(data.value?.commits ?? []);
  const referencedHash = targetHash || selectedCommitHash.value || "";
  const referencedCommit = commits.find(
    (item) => item.hash === referencedHash,
  );
  const defaultHash = referencedCommit?.shortHash || referencedHash.slice(0, 8);
  commitMarkCreateDialog.value = {
    visible: true,
    loading: false,
    targetHash: defaultHash,
    color: "",
    remark: "",
    message: "",
  };
}

function closeCommitMarkCreateDialog() {
  if (commitMarkCreateDialog.value.loading) return;
  commitMarkCreateDialog.value.visible = false;
}

async function confirmCommitMarkCreate() {
  const project = activeProject.value;
  if (!project || commitMarkCreateDialog.value.loading) return;
  const targetHash = commitMarkCreateDialog.value.targetHash.trim();
  const color = commitMarkCreateDialog.value.color.trim();
  if (!targetHash) {
    commitMarkCreateDialog.value.message = "请输入目标版本短 hash";
    return;
  }
  if (!color) {
    commitMarkCreateDialog.value.message = "请选择标记颜色";
    return;
  }
  commitMarkCreateDialog.value.loading = true;
  try {
    const mark = await bridge.agent.createGitTreeCommitMark(
      project.projectId,
      targetHash,
      color,
      commitMarkCreateDialog.value.remark,
    );
    commitMarks.value = [
      mark,
      ...commitMarks.value.filter((item) => item.id !== mark.id),
    ];
    commitMarkCreateDialog.value.visible = false;
    commitMarkCreateDialog.value.message = "";
  } catch (e) {
    commitMarkCreateDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    commitMarkCreateDialog.value.loading = false;
  }
}

// ===== 两点筛查（commit range）=====
// 选择两个 commit（可搜索），确定后只加载两点之间的历史，
// 并在区间两端各多带 commitRangeBufferCount 条提交作为缓冲，
// 让用户在结果上下继续滚动时不会立刻触底。
const commitRangeBufferCount = 50;
const commitRangeOptionLimit = 400;
// 两点筛查选择器的「完整历史检索」：每次拉取的条数、参与匹配的最大历史条数。
const commitRangeSearchPageSize = 60;
const commitRangeSearchMaxCommits = 20000;
// 两点筛查确定后，自动给区间两端点打标：起点 / 终点各用一种颜色，
// 让用户回到完整历史时也能一眼分辨这两个端点。
const commitRangeFromMarkColor = "#3a86ff";
const commitRangeToMarkColor = "#e63946";
const commitRangeDialog = ref({
  visible: false,
  loading: false,
  submitting: false,
  fromHash: "",
  toHash: "",
  commits: [] as GitTreeCommit[],
  message: "",
});
const commitRangePicker = ref<"" | "from" | "to">("");
const commitRangeSearch = ref("");
const commitRangeSearchInputRef = ref<HTMLInputElement | null>(null);
const commitRangeOptionListRef = ref<HTMLElement | null>(null);
// 已知的 commit（hash → commit）：选择器触发区、选项列表都从这里取标题，
// 因此即使某条候选是被检索出来的（不在当前 history 窗口内）也能正常显示描述。
const commitRangeKnownCommits = ref<Record<string, GitTreeCommit>>({});
// 关键字检索结果：为空数组表示「已检索且没有匹配」，为 null 表示当前未按关键字过滤。
const commitRangeHistoryResults = ref<GitTreeCommit[] | null>(null);
const commitRangeSearchLoading = ref(false);
const commitRangeSearchHasMore = ref(false);
// 已向完整历史请求的返回条数上限：继续下滑时递增，从而拿到更深处的 commit。
const commitRangeHistoryLimit = ref(commitRangeSearchPageSize);
const commitRangeSearchSeq = ref(0);
let commitRangeSearchTimer: number | null = null;

function rememberCommitRangeCommits(rows: GitTreeCommit[]) {
  if (!rows.length) return;
  const next = { ...commitRangeKnownCommits.value };
  for (const commit of rows) {
    if (commit?.hash) next[commit.hash] = commit;
  }
  commitRangeKnownCommits.value = next;
}

function mergeCommitRangeOptions(rows: GitTreeCommit[]) {
  const map = new Map<string, GitTreeCommit>();
  const source = [...rows, ...realGitTreeCommits(data.value?.commits ?? [])];
  for (const commit of source) {
    if (!commit.hash || map.has(commit.hash)) continue;
    map.set(commit.hash, commit);
  }
  // 与 history 列表保持一致：新的在前（date 为 "YYYY-MM-DD HH:mm"，可直接按字典序倒排）。
  return Array.from(map.values())
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .slice(0, commitRangeOptionLimit);
}

const filteredCommitRangeOptions = computed(() => {
  const keyword = commitRangeSearch.value.trim().toLowerCase();
  const historyResults = commitRangeHistoryResults.value;
  // 未输入关键字：只展示当前候选（含已补进来的完整历史候选），避免残留上一次的关键字结果。
  if (!keyword) return commitRangeDialog.value.commits;
  // 关键字检索结果由后端在完整历史里匹配（含分支名等字段），直接采用，避免前端二次过滤漏掉。
  if (historyResults !== null) return historyResults;
  // 关键字刚输入、检索结果尚未返回时，先对当前候选做一次本地过滤，保证输入即时有反馈。
  return commitRangeDialog.value.commits.filter(
    (commit) =>
      commit.subject.toLowerCase().includes(keyword) ||
      commit.shortHash.toLowerCase().includes(keyword) ||
      commit.hash.toLowerCase().includes(keyword) ||
      commit.author.toLowerCase().includes(keyword),
  );
});

// 选择器是否处于「检索完整历史」的等待状态：命中关键字但结果尚未返回时也算，避免误显示空态。
const commitRangeOptionsSearching = computed(
  () =>
    commitRangeSearchLoading.value ||
    (Boolean(commitRangeSearch.value.trim()) &&
      commitRangeHistoryResults.value === null),
);

async function searchCommitRangeHistory(keyword: string, options: { append?: boolean } = {}) {
  const project = activeProject.value;
  if (!project) return;
  const append = options.append === true;
  // 后端按「扫描历史条数 + 返回条数」工作，没有稳定的 offset 语义：
  // 因此「继续下滑」通过递增返回条数上限来拿到更深处的 commit（与已加载结果按 hash 去重合并）。
  const limit = append
    ? Math.min(commitRangeSearchPageSize * 8, commitRangeHistoryLimit.value + commitRangeSearchPageSize)
    : commitRangeSearchPageSize;
  const seq = ++commitRangeSearchSeq.value;
  const abortTick = beginGitTreeAbortScope();
  commitRangeSearchLoading.value = true;
  try {
    const result = await bridge.agent.searchGitTreeCommitRefs(project.projectId, {
      keyword,
      limit,
      maxCommits: commitRangeSearchMaxCommits,
    });
    if (seq !== commitRangeSearchSeq.value || isGitTreeAborted(abortTick)) return;
    const rows = result.results ?? [];
    commitRangeHistoryLimit.value = limit;
    // 返回条数已达到本次上限，说明后面可能还有更深的提交值得继续加载。
    commitRangeSearchHasMore.value = rows.length >= limit;
    rememberCommitRangeCommits(rows);
    if (keyword.trim()) {
      // 关键字检索：结果即候选列表；补页时按 hash 去重后追加。
      const previous = append ? (commitRangeHistoryResults.value ?? []) : [];
      const merged = new Map<string, GitTreeCommit>();
      for (const commit of [...previous, ...rows]) {
        if (commit?.hash && !merged.has(commit.hash)) merged.set(commit.hash, commit);
      }
      commitRangeHistoryResults.value = Array.from(merged.values());
      return;
    }
    // 空关键字：把完整历史里较新的提交补进当前候选，让用户不输入关键字也能选到窗口外的版本。
    commitRangeHistoryResults.value = null;
    commitRangeDialog.value = {
      ...commitRangeDialog.value,
      commits: mergeCommitRangeOptions([...rows, ...commitRangeDialog.value.commits]),
    };
  } catch {
    if (seq !== commitRangeSearchSeq.value || isGitTreeAborted(abortTick)) return;
    if (!append) {
      commitRangeHistoryResults.value = keyword.trim() ? [] : null;
      commitRangeSearchHasMore.value = false;
    }
  } finally {
    if (seq === commitRangeSearchSeq.value && !isGitTreeAborted(abortTick)) {
      commitRangeSearchLoading.value = false;
    }
  }
}

function resetCommitRangeSearchState() {
  if (commitRangeSearchTimer !== null) {
    window.clearTimeout(commitRangeSearchTimer);
    commitRangeSearchTimer = null;
  }
  commitRangeSearchSeq.value += 1;
  commitRangeSearch.value = "";
  commitRangeHistoryResults.value = null;
  commitRangeSearchLoading.value = false;
  commitRangeSearchHasMore.value = false;
  commitRangeHistoryLimit.value = commitRangeSearchPageSize;
}

// 输入关键字时防抖地在「完整历史」里检索，避免每个字符都扫一遍历史。
function scheduleCommitRangeHistorySearch() {
  if (commitRangeSearchTimer !== null) window.clearTimeout(commitRangeSearchTimer);
  commitRangeSearchTimer = window.setTimeout(() => {
    commitRangeSearchTimer = null;
    commitRangeHistoryLimit.value = commitRangeSearchPageSize;
    void searchCommitRangeHistory(commitRangeSearch.value, { append: false });
  }, 260);
}

// 候选列表滚动到底部时继续补一页完整历史，使选择器可以一直往外翻。
function handleCommitRangeOptionScroll(event: Event) {
  const target = event.currentTarget as HTMLElement | null;
  if (!target || commitRangeSearchLoading.value || !commitRangeSearchHasMore.value) return;
  const bottomDistance = target.scrollHeight - target.scrollTop - target.clientHeight;
  if (bottomDistance > 48) return;
  void searchCommitRangeHistory(commitRangeSearch.value, { append: true });
}

watch(commitRangeSearch, (keyword) => {
  if (!commitRangeDialog.value.visible) return;
  if (!keyword.trim()) {
    // 清空关键字：回到当前候选（并保留已补进来的完整历史候选）。
    if (commitRangeSearchTimer !== null) {
      window.clearTimeout(commitRangeSearchTimer);
      commitRangeSearchTimer = null;
    }
    commitRangeSearchSeq.value += 1;
    commitRangeHistoryResults.value = null;
    commitRangeSearchLoading.value = false;
    return;
  }
  scheduleCommitRangeHistorySearch();
});

const canConfirmCommitRange = computed(() => {
  const dialog = commitRangeDialog.value;
  return Boolean(
    !dialog.submitting &&
      dialog.fromHash &&
      dialog.toHash &&
      dialog.fromHash !== dialog.toHash,
  );
});

function commitRangeEndpointLabel(hash: string) {
  if (!hash) return gt("commitRange.placeholder");
  const commit =
    commitRangeKnownCommits.value[hash] ??
    commitRangeDialog.value.commits.find((item) => item.hash === hash);
  if (!commit) return hash.slice(0, 8);
  return `${commit.shortHash} · ${commit.subject}`;
}

// 端点是否已打上「两点筛查」的自动标记（用于在选择器里给端点加颜色点）。
function commitRangeEndpointColor(which: "from" | "to", hash: string) {
  if (!hash) return "";
  return markColorOf(hash) || (which === "from" ? commitRangeFromMarkColor : commitRangeToMarkColor);
}

function closeCommitRangePicker() {
  commitRangePicker.value = "";
  commitRangeSearch.value = "";
  commitRangeSearchInputRef.value = null;
}

async function openCommitRangePicker(which: "from" | "to") {
  if (commitRangeDialog.value.submitting) return;
  const activeHash =
    which === "from"
      ? commitRangeDialog.value.fromHash
      : commitRangeDialog.value.toHash;
  commitRangePicker.value = which;
  commitRangeSearch.value = "";
  await nextTick();
  commitRangeSearchInputRef.value?.focus();
  if (activeHash) void scrollCommitRangeOptionIntoView(activeHash);
  // 弹窗初始候选只有当前历史窗口那一页：若数量偏少，顺带在完整历史里补一页，
  // 这样「不输入关键字」也能选到窗口之外的版本，并由滚动继续补页。
  if (commitRangeDialog.value.commits.length < commitRangeSearchPageSize) {
    void searchCommitRangeHistory("", { append: false });
  } else {
    // 候选已足够多时同样允许向下滚动继续扩展（标记为「可继续检索」）。
    commitRangeSearchHasMore.value = true;
  }
}

function selectCommitRangeEndpoint(which: "from" | "to", commit: GitTreeCommit) {
  if (!commit.hash) return;
  rememberCommitRangeCommits([commit]);
  if (which === "from") commitRangeDialog.value.fromHash = commit.hash;
  else commitRangeDialog.value.toHash = commit.hash;
  commitRangeDialog.value.message = "";
  closeCommitRangePicker();
}

async function scrollCommitRangeOptionIntoView(hash: string) {
  const container = commitRangeOptionListRef.value;
  if (!container || !hash) return;
  await nextTick();
  const target = Array.from(
    container.querySelectorAll<HTMLElement>("[data-commit-range-hash]"),
  ).find((element) => element.dataset.commitRangeHash === hash);
  target?.scrollIntoView({
    behavior: "auto",
    block: "center",
    inline: "nearest",
  });
}

async function displayCommitRangeDialog() {
  const project = activeProject.value;
  if (!project || !activeProjectId.value) return;
  resetCommitRangeSearchState();
  closeCommitRangePicker();
  commitRangeDialog.value = {
    visible: true,
    loading: true,
    submitting: false,
    fromHash: "",
    toHash: "",
    commits: [],
    message: "",
  };

  const abortTick = beginGitTreeAbortScope();
  try {
    // 除当前已加载的历史外，再补一页（240 条）提交，让可选列表足够大、可搜索。
    const result = await bridge.agent.getGitTreeCommitLog(
      project.projectId,
      selectedCommitHash.value || undefined,
      1,
    );
    if (isGitTreeAborted(abortTick)) return;
    if (!commitRangeDialog.value.visible) return;
    rememberCommitRangeCommits(result.commits ?? []);
    const options = mergeCommitRangeOptions(result.commits ?? []);
    const latestHash = options[0]?.hash ?? "";
    const preferredFrom = options.some(
      (commit) => commit.hash === selectedCommitHash.value,
    )
      ? selectedCommitHash.value
      : latestHash;
    commitRangeDialog.value = {
      ...commitRangeDialog.value,
      loading: false,
      commits: options,
      fromHash: preferredFrom,
      // 默认终点取最新版本；若与起点相同则留空，由用户显式选择。
      toHash: preferredFrom === latestHash ? "" : latestHash,
    };
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    commitRangeDialog.value.loading = false;
    commitRangeDialog.value.message =
      e instanceof Error ? e.message : String(e);
  }
}

function closeCommitRangeDialog() {
  if (commitRangeDialog.value.submitting) return;
  commitRangeDialog.value.visible = false;
  commitRangeDialog.value.message = "";
  resetCommitRangeSearchState();
  closeCommitRangePicker();
}

/**
 * 给两点筛查的两个端点自动打标（起点 / 终点各一种颜色），
 * 这样用户回到完整历史（或不带区间过滤的列表）时也能一眼看出这两个端点。
 * 已经打过标（含用户自己设的颜色）时不会覆盖：后端对同一 hash 返回既有标记，这里只做去重回填。
 */
async function markCommitRangeEndpoints(
  projectId: string,
  fromHash: string,
  toHash: string,
) {
  const targets: { hash: string; color: string }[] = [
    { hash: fromHash, color: commitRangeFromMarkColor },
    { hash: toHash, color: commitRangeToMarkColor },
  ];
  for (const target of targets) {
    if (!target.hash) continue;
    if (commitMarksMap.value[target.hash]?.color === target.color) continue;
    try {
      const mark = await bridge.agent.createGitTreeCommitMark(
        projectId,
        target.hash,
        target.color,
      );
      commitMarks.value = [
        mark,
        ...commitMarks.value.filter((item) => item.id !== mark.id),
      ];
    } catch {
      // 打标失败不影响「两点之间」的历史加载，静默忽略。
    }
  }
}

async function confirmCommitRange() {
  const project = activeProject.value;
  const dialog = commitRangeDialog.value;
  if (!project || dialog.submitting) return;
  const fromRef = dialog.fromHash.trim();
  const toRef = dialog.toHash.trim();
  if (!fromRef || !toRef) {
    dialog.message = gt("commitRange.notFound");
    return;
  }
  if (fromRef === toRef) {
    dialog.message = gt("commitRange.sameCommit");
    return;
  }

  dialog.submitting = true;
  dialog.message = gt("commitRange.loadingRange");
  closeCommitRangePicker();
  const requestSeq = ++gitTreeRequestSeq.value;
  // 两点区间脱离分支 scope：否则 selectedLogBranch 的 reachable 过滤会把区间结果二次裁掉。
  activeWorkspaceTab.value = "history";
  selectedLogBranch.value = "";
  commitLogLoadingContent.value = true;
  error.value = "";

  try {
    const result = await bridge.agent.getGitTreeCommitLogBetween(
      project.projectId,
      fromRef,
      toRef,
      commitRangeBufferCount,
    );
    if (!isCurrentGitTreeRequest(requestSeq)) return;
    if (!result.fromResolvedHash || !result.toResolvedHash) {
      dialog.message = gt("commitRange.notFound");
      return;
    }

    // 两个端点自动打标（起点 / 终点各一种颜色），便于在完整历史里区分。
    void markCommitRangeEndpoints(
      project.projectId,
      result.fromResolvedHash,
      result.toResolvedHash,
    );

    const commits = result.commits ?? [];
    const realCount = realGitTreeCommits(commits).length;
    if (data.value) {
      data.value = {
        ...data.value,
        commits,
        selectedCommit: null,
        selectedCommitFiles: [],
        selectedFilePatch: "",
      };
    }
    commitLogPage.value = result.nextPage;
    commitLogHasMore.value = Boolean(result.hasMore);
    commitLogHasMoreBefore.value = Boolean(result.hasMoreBefore);
    commitLogWindowStartIndex.value = result.windowStartIndex ?? 0;
    commitLogWindowEndIndex.value = result.windowEndIndex ?? realCount;

    const targetCommit =
      result.selectedCommit ?? realGitTreeCommits(commits)[0] ?? null;
    if (targetCommit?.hash) {
      selectedCommitHash.value = targetCommit.hash;
      selectedFilePath.value = "";
      selectedFilesShow.value = false;
      selectedFilePathShow.value = false;
      if (data.value) {
        data.value = { ...data.value, selectedCommit: targetCommit };
      }
      await loadCommitDetail(targetCommit, "");
      await jumpToSelectedVersion(targetCommit.hash);
      flashCommitLogRow(targetCommit.hash);
    }

    dialog.visible = false;
    dialog.message = "";
    // 换数据期间先禁止滚动分页，避免列表替换的瞬间被判定为触顶/触底而多加载一轮。
    tableLoadingAllow.value = false;
    await nextTick();
    updateGitLogVirtualViewport();
    observeCommitLogBottom();
    window.setTimeout(() => {
      tableLoadingAllow.value = true;
    }, 200);

    if (!realCount) {
      toast.show(gt("commitRange.emptyResult"), "info", 2400);
    } else {
      toast.show(gt("commitRange.loaded", { count: realCount }), "success", 2000);
    }
  } catch (e) {
    if (isCurrentGitTreeRequest(requestSeq)) {
      dialog.message = e instanceof Error ? e.message : String(e);
    }
  } finally {
    if (isCurrentGitTreeRequest(requestSeq)) {
      dialog.submitting = false;
      commitLogLoadingContent.value = false;
    }
  }
}

function saveHistoryScrollPosition(projectId = activeProjectId.value) {
  const container = gitLogTableRef.value;
  if (!projectId || !container) return;

  historyScrollPositions.value = {
    ...historyScrollPositions.value,
    [projectId]: container.scrollTop,
  };
}

async function restoreHistoryScrollPosition(projectId = activeProjectId.value) {
  const savedScrollTop = historyScrollPositions.value[projectId];
  if (!projectId || savedScrollTop === undefined) return;

  await nextTick();
  await sleep();

  const container = gitLogTableRef.value;
  if (!container) return;
  container.scrollTo({ top: savedScrollTop, behavior: "auto" });
  updateGitLogVirtualViewport();
}

const gitTreeViewportWidth = ref(
  typeof window === "undefined" ? 1440 : window.innerWidth,
);

const minProjectPaneWidth = 200;
const maxProjectPaneWidth = 640;
const minWorkspaceWidth = 520;
const minNavWidth = 176;
const maxNavWidth = 520;
const minDetailHeight = 180;
const minLogHeight = 180;
const minDetailFileWidth = 220;
const maxDetailFileWidth = 560;
const minDiffWidth = 360;
const minWorkspaceStagingSectionHeight = 96;
const workspaceStagingResizerHeight = 7;
const minLogGraphWidth = 48;
const minLogDescWidth = 180;
const minLogHashWidth = 84;
const maxLogHashWidth = 180;
const minLogAuthorWidth = 170;
const maxLogAuthorWidth = 320;
const minLogDateWidth = 120;
const maxLogDateWidth = 220;
const logColumnWidths = ref({
  graph: 166,
  desc: 260,
  hash: 110,
  author: 180,
  date: 145,
});
const isResizingLogColumn = ref<null | keyof typeof logColumnWidths.value>(
  null,
);
const logColumnResizeStart = ref({
  x: 0,
  widths: { graph: 92, desc: 260, hash: 110, author: 180, date: 130 },
});

const sourceProjects = computed(() =>
  projectSummaries.value.length ? projectSummaries.value : props.projects,
);
const activeProject = computed(
  () =>
    sourceProjects.value.find(
      (project) => project.projectId === activeProjectId.value,
    ) ?? null,
);
const repoProjects = computed(() => sourceProjects.value);
const gitTreeHomeStats = computed(() => {
  const projects = repoProjects.value;
  return {
    total: projects.length,
    git: projects.filter((project) => project.isRepo !== false).length,
    checking: projects.filter(
      (project) => projectRepoCheckingState.value[project.projectId],
    ).length,
    unavailable: projects.filter((project) => project.isRepo === false).length,
  };
});
const gitTreeHomeProjects = computed(() =>
  repoProjects.value.filter((project) => project.isRepo !== false),
);
const filteredProjects = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  if (!keyword) return repoProjects.value;
  return repoProjects.value.filter(
    (project) =>
      project.name.toLowerCase().includes(keyword) ||
      project.rootPath.toLowerCase().includes(keyword),
  );
});

// ---------------------------------------------------------------------------
// 左侧项目分组（与 agent 模块左侧项目列表共用同一份分组数据）
// 数据模型：workspace.json 中 groups 列表 + 项目上的 groupId。
// 未归属任何分组的项目统一展示在「未分组」区域；若一个分组都没有，
// 则保持原有的扁平项目列表（不额外显示「未分组」标题）。
// ---------------------------------------------------------------------------
/** 「未分组」虚拟行在折叠状态记录里的 key（真实分组用 group.id） */
const UNGROUPED_GROUP_KEY = "__ungrouped__";

interface GitTreeProjectGroupSection {
  key: string;
  group: ProjectGroup | null;
  name: string;
  projects: GitTreeProjectSummary[];
  /** 存在自定义分组时才需要区段标题，未分组时维持原有扁平列表观感 */
  showHeader: boolean;
}

const collapsedProjectGroups = ref<Record<string, boolean>>({});
const projectGroups = computed<ProjectGroup[]>(() => props.groups ?? []);

/**
 * 分组区段顺序：未分组在前，自定义分组按 workspace.json 中的顺序追加在其后，
 * 与 agent 模块左侧项目列表保持一致（同一个分组、同一批项目）。
 */
const filteredProjectSections = computed<GitTreeProjectGroupSection[]>(() => {
  const groups = projectGroups.value;
  const keyword = query.value.trim().toLowerCase();
  const projectsByGroup = new Map<string, GitTreeProjectSummary[]>();
  for (const group of groups) projectsByGroup.set(group.id, []);

  const ungrouped: GitTreeProjectSummary[] = [];
  for (const project of filteredProjects.value) {
    const bucket = project.groupId
      ? projectsByGroup.get(project.groupId)
      : undefined;
    if (bucket) bucket.push(project);
    else ungrouped.push(project);
  }

  const sections: GitTreeProjectGroupSection[] = [];
  // 没有自定义分组时保持原有扁平列表观感（不显示「未分组」标题）。
  // 有分组时，若未分组项目为空则整段隐藏，避免出现空标题。
  if (ungrouped.length || !groups.length) {
    sections.push({
      key: UNGROUPED_GROUP_KEY,
      group: null,
      name: gt("ungroupedProjects"),
      projects: ungrouped,
      showHeader: groups.length > 0,
    });
  }

  for (const group of groups) {
    const groupProjects = projectsByGroup.get(group.id) ?? [];
    // 搜索中时隐藏没有匹配项目的分组，避免出现一串空标题。
    if (keyword && !groupProjects.length) continue;
    sections.push({
      key: group.id,
      group,
      name: group.name,
      projects: groupProjects,
      showHeader: true,
    });
  }

  return sections;
});

const hasFilteredProjects = computed(() =>
  filteredProjectSections.value.some((section) => section.projects.length > 0),
);

function isProjectGroupCollapsed(key: string) {
  return collapsedProjectGroups.value[key] ?? false;
}

function toggleProjectGroupCollapse(key: string) {
  collapsedProjectGroups.value = {
    ...collapsedProjectGroups.value,
    [key]: !isProjectGroupCollapsed(key),
  };
}
const selectedCommit = computed(() => {
  return data.value?.selectedCommit ?? null;
});
const fileOpenApps = [
  { id: "vscode", label: "VS Code", iconSrc: vscodeIcon, type: "file" },
  { id: "cursor", label: "Cursor", iconSrc: cursorIcon, type: "file" },
  { id: "finder", label: "Finder", iconSrc: finderIcon, type: "reveal" },
  { id: "terminal", label: "Terminal", iconSrc: terminalIcon, type: "project" },
  { id: "iterm", label: "iTerm2", iconSrc: itermIcon, type: "project" },
  { id: "xcode", label: "Xcode", iconSrc: xcodeIcon, type: "file" },
] as const;

/**
 * 当前平台可用的「打开方式」。
 *
 * iTerm2 / Xcode 是 macOS 独占应用，Windows 既装不了也打不开，直接过滤；
 * Terminal 在 Windows 上显示为 Windows Terminal。macOS 上列表与原来完全一致。
 *
 * 实现上刻意**不改写 `label`**：`fileOpenApps` 是 `as const`，`label` 是字面量类型，
 * 覆盖成普通 string 会破坏 `FileEditorApp` 那套 Extract 类型收窄。
 * 因此额外挂一个 `displayLabel` 专供模板显示。
 */
const { isWindows, externalTerminalLabel, canUseSourceTreeCli } = usePlatformCapabilities();
const availableFileOpenApps = computed(() =>
  fileOpenApps
    .filter((item) => !isWindows.value || (item.id !== "iterm" && item.id !== "xcode"))
    .map((item) => ({
      ...item,
      displayLabel:
        isWindows.value && item.id === "terminal"
          ? externalTerminalLabel.value
          : (item.label as string),
    })),
);
const workspaceCommitPrefixOptions: {
  value: WorkspaceCommitPrefix;
  label: string;
}[] = [
  { value: "auto", label: "auto" },
  { value: "feat", label: "feat" },
  { value: "fix", label: "fix" },
  { value: "refactor", label: "refactor" },
  { value: "style", label: "style" },
  { value: "docs", label: "docs" },
  { value: "test", label: "test" },
  { value: "chore", label: "chore" },
];
const workspaceCommitLanguageOptions: {
  value: WorkspaceCommitLanguage;
  label: string;
}[] = [
  { value: "zh-CN", label: "zh-CN" },
  { value: "en", label: "en" },
  { value: "auto", label: "auto" },
];
function workspaceCommitPrefixOptionLabel(value: WorkspaceCommitPrefix) {
  if (value === "auto") return gt("commitBox.auto");
  return value;
}
function workspaceCommitLanguageOptionLabel(value: WorkspaceCommitLanguage) {
  if (value === "zh-CN") return gt("commitBox.chinese");
  if (value === "en") return gt("commitBox.english");
  return gt("commitBox.auto");
}
const workspaceCommitPrefixLabel = computed(() =>
  workspaceCommitPrefixOptionLabel(workspaceCommitPrefix.value),
);
const workspaceCommitLanguageLabel = computed(() =>
  workspaceCommitLanguageOptionLabel(workspaceCommitLanguage.value),
);
type FileOpenApp = (typeof fileOpenApps)[number];
type FileEditorApp = Extract<FileOpenApp, { type: "file" }>;
function isFileEditorApp(app: FileOpenApp): app is FileEditorApp {
  return app.type === "file";
}
const selectedFiles = computed(() => data.value?.selectedCommitFiles ?? []);
const selectedPatch = computed(() => data.value?.selectedFilePatch ?? "");
function parseDiffPatchLines(patch: string) {
  let oldLine = 0;
  let newLine = 0;
  let hunkIndex = 0;
  const fileHeader: string[] = [];
  const lines: {
    key: string;
    content: string;
    displayContent: string;
    hunkKey: string;
    hunkLabel: string;
    hunkPatch: string;
    marker: string;
    oldLineNumber: string;
    newLineNumber: string;
    actionLineNumber: string;
    type: string;
  }[] = [];
  let currentHunkLineIndex = -1;
  let currentHunkPatchLines: string[] = [];

  function finishHunkPatch() {
    if (currentHunkLineIndex < 0) return;
    lines[currentHunkLineIndex].hunkPatch = [
      ...fileHeader,
      ...currentHunkPatchLines,
    ].join("\n");
  }

  patch.split("\n").forEach((content, index) => {
    const type = diffLineType(content);
    const hunkMatch = content.match(
      /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/,
    );
    let oldLineNumber = "";
    let newLineNumber = "";
    let actionLineNumber = "";
    let marker = "";
    let displayContent = content;
    let hunkLabel = "";
    let hunkKey = "";

    if (type === "meta" || type === "file") {
      if (content.startsWith("diff --git ")) fileHeader.length = 0;
      fileHeader.push(content);
      return;
    }

    if (hunkMatch) {
      finishHunkPatch();
      hunkIndex += 1;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      const oldCount = Number(hunkMatch[2] ?? 1);
      const newCount = Number(hunkMatch[4] ?? 1);
      const oldEnd = Math.max(oldLine, oldLine + oldCount - 1);
      const newEnd = Math.max(newLine, newLine + newCount - 1);
      hunkKey = `hunk-${hunkIndex}-${oldLine}-${newLine}`;
      hunkLabel = gt("diff.hunkLabel", {
        index: hunkIndex,
        oldStart: oldLine,
        oldEnd,
        newStart: newLine,
        newEnd,
      });
      displayContent = hunkLabel;
      actionLineNumber = String(newLine);
      currentHunkPatchLines = [content];
    } else {
      if (currentHunkLineIndex >= 0) currentHunkPatchLines.push(content);

      if (content.startsWith("\\ No newline")) {
        displayContent = content;
      } else if (type === "delete") {
        oldLineNumber = String(oldLine);
        actionLineNumber = oldLineNumber;
        oldLine += 1;
        marker = "-";
        displayContent = content.slice(1);
      } else if (type === "add") {
        newLineNumber = String(newLine);
        actionLineNumber = newLineNumber;
        newLine += 1;
        marker = "+";
        displayContent = content.slice(1);
      } else if (type === "context") {
        oldLineNumber = oldLine ? String(oldLine) : "";
        newLineNumber = newLine ? String(newLine) : "";
        actionLineNumber = newLineNumber || oldLineNumber;
        if (oldLine) oldLine += 1;
        if (newLine) newLine += 1;
        displayContent = content.startsWith(" ") ? content.slice(1) : content;
      }
    }

    const line = {
      key: `${index}-${content}`,
      content,
      displayContent,
      hunkKey,
      hunkLabel,
      hunkPatch: "",
      marker,
      oldLineNumber,
      newLineNumber,
      actionLineNumber,
      type,
    };
    lines.push(line);
    if (hunkMatch) currentHunkLineIndex = lines.length - 1;
  });

  finishHunkPatch();
  return lines;
}

/**
 * 行号栏（左侧两列行号）的列宽：按当前 patch 内最大行号的位数自适应。
 *
 * 行号栏是固定宽度的 sticky 列。位数超过列宽时，多出来的数字会溢出到下一列，
 * 并被下一列的不透明背景盖住（表现为左侧行号被截断、末位数字消失）。
 * 4 位以内沿用原设计宽度 2.6rem，5 位及以上按位数加宽，保证行号完整可见。
 */
function diffGutterDigits(
  lines: { oldLineNumber?: string; newLineNumber?: string }[],
) {
  let digits = 0;
  for (const line of lines) {
    digits = Math.max(
      digits,
      (line.oldLineNumber ?? "").length,
      (line.newLineNumber ?? "").length,
    );
  }
  return Math.max(1, digits);
}

function diffGutterColumnWidth(
  lines: { oldLineNumber?: string; newLineNumber?: string }[],
) {
  return `max(2.6rem, calc(${diffGutterDigits(lines)}ch + 1.15rem))`;
}

const selectedPatchLines = computed(() =>
  parseDiffPatchLines(selectedPatch.value),
);
const searchSelectedPatchLines = computed(() =>
  parseDiffPatchLines(searchSelectedFilePatch.value),
);
const workspacePatchLines = computed(() =>
  parseDiffPatchLines(workspacePatch.value),
);
function diffFilePathFromHeader(line: string) {
  const match = line.match(/^diff --git a\/(.*?) b\/(.*)$/);
  if (!match) return "";
  const oldPath = match[1] ?? "";
  const newPath = match[2] ?? "";
  return newPath && newPath !== "/dev/null" ? newPath : oldPath;
}

function parseStashPatchModules(patch: string) {
  const lines = patch.split("\n");
  const firstDiffIndex = lines.findIndex((line) =>
    line.startsWith("diff --git "),
  );
  const statLines = (
    firstDiffIndex >= 0 ? lines.slice(0, firstDiffIndex) : lines
  )
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const diffLines = firstDiffIndex >= 0 ? lines.slice(firstDiffIndex) : [];
  const modules: { key: string; filePath: string; patch: string }[] = [];
  let currentFilePath = "";
  let currentLines: string[] = [];

  diffLines.forEach((line) => {
    if (line.startsWith("diff --git ")) {
      if (currentLines.length) {
        modules.push({
          key: `${modules.length}-${currentFilePath || "unknown"}`,
          filePath: currentFilePath || gt("files.unknownFile"),
          patch: currentLines.join("\n"),
        });
      }
      currentFilePath = diffFilePathFromHeader(line) || gt("files.unknownFile");
      currentLines = [line];
      return;
    }
    currentLines.push(line);
  });

  if (currentLines.length) {
    modules.push({
      key: `${modules.length}-${currentFilePath || "unknown"}`,
      filePath: currentFilePath || gt("files.unknownFile"),
      patch: currentLines.join("\n"),
    });
  }

  return { statLines, modules };
}

const selectedStashPatchModules = computed(() =>
  parseStashPatchModules(selectedStashPatch.value),
);
const selectedStashStatText = computed(() =>
  selectedStashPatchModules.value.statLines.join("\n"),
);
const selectedStashFileDiffSections = computed(() =>
  selectedStashPatchModules.value.modules.map((module) => {
    const lines = parseDiffPatchLines(module.patch);
    return {
      ...module,
      lines,
      gutterWidth: diffGutterColumnWidth(lines),
    };
  }),
);

/**
 * 行号栏第 2 列（新行号）的 sticky 偏移：必须等于第 1 列的实际宽度。
 * 否则第 1 列自适应加宽后会压在第 2 列上方，形成重影。
 */
function diffGutterStickyLeft(
  lines: { oldLineNumber?: string; newLineNumber?: string }[],
) {
  return diffGutterColumnWidth(lines);
}

const selectedWorkspaceFiles = computed(() =>
  workspaceStatusFiles.value.filter(
    (file) => selectedWorkspaceFilePaths.value[file.path],
  ),
);
const selectedWorkspaceFileCount = computed(
  () => selectedWorkspaceFiles.value.length,
);
const stagedWorkspaceFiles = computed(() =>
  workspaceStatusFiles.value.filter(
    (file) => selectedWorkspaceFilePaths.value[file.path],
  ),
);
const unstagedWorkspaceFiles = computed(() =>
  workspaceStatusFiles.value.filter(
    (file) => !selectedWorkspaceFilePaths.value[file.path],
  ),
);
const filteredStagedWorkspaceFiles = computed(() =>
  filteredWorkspaceStatusFiles.value.filter(
    (file) => selectedWorkspaceFilePaths.value[file.path],
  ),
);
const filteredUnstagedWorkspaceFiles = computed(() =>
  filteredWorkspaceStatusFiles.value.filter(
    (file) => !selectedWorkspaceFilePaths.value[file.path],
  ),
);
const filteredStagedWorkspaceFileCount = computed(
  () => filteredStagedWorkspaceFiles.value.length,
);
const filteredUnstagedWorkspaceFileCount = computed(
  () => filteredUnstagedWorkspaceFiles.value.length,
);
const stagedWorkspaceFileCount = computed(
  () => stagedWorkspaceFiles.value.length,
);
const unstagedWorkspaceFileCount = computed(
  () => unstagedWorkspaceFiles.value.length,
);
const selectedWorkspaceFile = computed(
  () =>
    workspaceStatusFiles.value.find(
      (file) => file.path === selectedWorkspaceFilePath.value,
    ) ??
    workspaceStatusFiles.value[0] ??
    null,
);
const selectedWorkspaceFileIsConflict = computed(() =>
  selectedWorkspaceFile.value
    ? workspaceFileIsConflict(selectedWorkspaceFile.value)
    : false,
);
const workspaceHasConflicts = computed(() =>
  workspaceStatusFiles.value.some((file) => workspaceFileIsConflict(file)),
);
const workspaceCommitterDisplay = computed(
  () => workspaceCommitter.value?.display || gt("commitBox.committerFallback"),
);
const canCreateStash = computed(
  () =>
    activeWorkspaceTab.value === "status" &&
    selectedWorkspaceFileCount.value > 0,
);
const selectedStash = computed(
  () =>
    stashItems.value.find((item) => item.ref === selectedStashRef.value) ??
    null,
);
const selectedFile = computed(
  () =>
    selectedFiles.value.find(
      (item) => item.filePath === selectedFilePath.value,
    ) ??
    selectedFiles.value[0] ??
    null,
);
const selectedSearchResult = computed(
  () =>
    gitTreeSearchResults.value.find(
      (item) => item.hash === selectedSearchCommitHash.value,
    ) ??
    gitTreeSearchResults.value[0] ??
    null,
);
const selectedSearchFile = computed(
  () =>
    searchSelectedCommitFiles.value.find(
      (item) => item.filePath === selectedSearchFilePath.value,
    ) ??
    searchSelectedCommitFiles.value[0] ??
    null,
);
const gitTreeSearchScopeBranches = computed(() => [
  { value: "remote-all", label: "所有远端分支" },
  ...remoteBranchItems.value.map((branch) => ({
    value: branch,
    label: branch,
  })),
]);
const canUseActiveRepo = computed(() => {
  const project = activeProject.value;
  if (!project) return false;
  if (data.value?.projectId === project.projectId) return data.value.isRepo;
  return projectRepoState.value[project.projectId] === true;
});
const graphLayout = computed(() =>
  buildSikaGraphLayout(filteredCommitRows.value),
);
const logResponsiveWidthProgress = computed(() =>
  Math.max(0, gitTreeViewportWidth.value - 1440),
);
const effectiveLogGraphWidth = computed(() =>
  clampLogColumnWidth(
    "graph",
    logColumnWidths.value.graph + logResponsiveWidthProgress.value * 0.18,
  ),
);
const effectiveLogDescWidth = computed(() =>
  clampLogColumnWidth(
    "desc",
    logColumnWidths.value.desc + logResponsiveWidthProgress.value * 0.45,
  ),
);
const graphRows = computed(() => graphLayout.value.commits);
const gitLogVirtualGraphTop = computed(() => gitLogVirtualHeaderHeight.value);
const gitLogVirtualTotalHeight = computed(
  () => graphRows.value.length * graphRowHeight,
);
const gitLogVirtualHeaderHeight = computed(() => 0);
const gitLogVirtualFooterHeight = computed(() =>
  commitLogLoadingMore.value || commitLogHasMore.value ? 44 : 0,
);
const gitLogVirtualBodyHeight = computed(
  () =>
    gitLogVirtualHeaderHeight.value +
    gitLogVirtualTotalHeight.value +
    gitLogVirtualFooterHeight.value,
);
const gitLogVirtualVisibleRange = computed(() => {
  const scrollTop = Math.max(
    0,
    gitLogVirtualScrollTop.value - gitLogVirtualHeaderHeight.value,
  );
  const viewportHeight = gitLogVirtualClientHeight.value || 520;
  const start = Math.max(
    0,
    Math.floor(scrollTop / graphRowHeight) - gitLogVirtualOverscan,
  );
  const end = Math.min(
    graphRows.value.length,
    Math.ceil((scrollTop + viewportHeight) / graphRowHeight) +
      gitLogVirtualOverscan,
  );
  return { start, end };
});
const visibleGraphRows = computed(() =>
  graphRows.value.slice(
    gitLogVirtualVisibleRange.value.start,
    gitLogVirtualVisibleRange.value.end,
  ),
);
const visibleGraphPaths = computed(() =>
  graphLayout.value.paths.filter((path) => {
    const rows = graphPathRows(path.d);
    return (
      rows.end >= gitLogVirtualVisibleRange.value.start &&
      rows.start <= gitLogVirtualVisibleRange.value.end
    );
  }),
);
const visibleGraphNodes = computed(() =>
  graphLayout.value.nodes.filter((node) => {
    const row = Math.floor(node.y / graphRowHeight);
    return (
      row >= gitLogVirtualVisibleRange.value.start &&
      row < gitLogVirtualVisibleRange.value.end
    );
  }),
);
const gitLogVirtualOffsetY = computed(
  () =>
    gitLogVirtualHeaderHeight.value +
    gitLogVirtualVisibleRange.value.start * graphRowHeight,
);
const gitLogVirtualViewportHeight = computed(() =>
  Math.max(
    graphRowHeight,
    (gitLogVirtualVisibleRange.value.end -
      gitLogVirtualVisibleRange.value.start) *
      graphRowHeight,
  ),
);
const filteredBranchNodes = computed(() =>
  filterBranchNodes(data.value?.branches ?? [], branchFilterQuery.value),
);
const filteredRemoteBranchNodes = computed(() =>
  filterBranchNodes(
    buildBranchTree(data.value?.remoteBranches ?? []),
    branchFilterQuery.value,
  ),
);
const hasAnyBranch = computed(() =>
  Boolean(
    filteredBranchNodes.value.length || filteredRemoteBranchNodes.value.length,
  ),
);
const localBranchNames = computed(() =>
  Array.from(new Set(localBranchItems.value.filter(Boolean))).sort((a, b) =>
    a.localeCompare(b),
  ),
);
const filteredLocalBranchNames = computed(() =>
  filterBranchOptions(localBranchNames.value, branchScopeSearch.value),
);
const selectedBranchScopeName = computed(
  () => selectedLogBranch.value || gt("filters.allBranches"),
);
const branchScopeHeadCommit = computed(() => {
  const scope = selectedLogBranch.value.trim();
  if (!scope || !data.value) return null;
  return defaultCommitForBranch(data.value, scope) ?? null;
});
const filteredCommitRows = computed(() => {
  const scope = selectedBranchScopeName.value.trim();
  const commits = data.value?.commits ?? [];
  let scopedCommits = commits;

  if (selectedLogBranch.value.trim()) {
    const headHash = branchScopeHeadCommit.value?.hash;
    if (headHash) {
      const reachable = collectReachableCommitHashes(headHash);
      scopedCommits = commits.filter(
        (commit) => commit.isGraphLine || reachable.has(commit.hash),
      );
    }
  }

  const descriptionKeyword = commitFilterDescription.value.trim().toLowerCase();
  const shortHashKeyword = commitFilterShortHash.value.trim().toLowerCase();
  const authorKeyword = commitFilterAuthor.value.trim().toLowerCase();
  const dateKeyword = commitFilterDate.value.trim();
  const hasFilter = Boolean(
    descriptionKeyword || shortHashKeyword || authorKeyword || dateKeyword,
  );

  if (!hasFilter) return scopedCommits;

  return scopedCommits.filter((commit) => {
    if (commit.isGraphLine) return false;
    const subject = commit.subject.toLowerCase();
    const shortHash = commit.shortHash.toLowerCase();
    const author = commit.author.toLowerCase();
    const date = commit.date || "";
    return (
      (!descriptionKeyword || subject.includes(descriptionKeyword)) &&
      (!shortHashKeyword || shortHash.includes(shortHashKeyword)) &&
      (!authorKeyword || author.includes(authorKeyword)) &&
      (!dateKeyword || date.startsWith(dateKeyword))
    );
  });
});

function commitBelongsToBranch(commit: { refs: string[] }, branchName: string) {
  const targetBranch = branchName.trim();
  if (!targetBranch) return false;

  return commit.refs.some((ref) => {
    const normalized = ref.replace(/^HEAD ->\s*/, "").trim();
    return normalized === targetBranch;
  });
}

const commitFilterDatePickerMonthLabel = computed(() => {
  const month =
    commitFilterDatePickerMonth.value || todayDateString().slice(0, 7);
  const [year, monthValue] = month.split("-");
  if (locale.value === "en") {
    return new Date(Number(year), Number(monthValue) - 1, 1).toLocaleDateString(
      "en",
      { year: "numeric", month: "long" },
    );
  }
  return gt("filters.monthLabel", { year, month: monthValue });
});

const commitFilterDateCalendarDays = computed(() => {
  const month =
    commitFilterDatePickerMonth.value || todayDateString().slice(0, 7);
  const [yearText, monthText] = month.split("-");
  const year = Number(yearText);
  const monthIndex = Number(monthText) - 1;
  const firstDay = new Date(year, monthIndex, 1);
  const start = new Date(firstDay);
  start.setDate(firstDay.getDate() - firstDay.getDay());
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const value = formatLocalDate(date);
    return {
      value,
      day: date.getDate(),
      currentMonth: date.getMonth() === monthIndex,
      today: value === todayDateString(),
      selected: value === commitFilterDate.value,
    };
  });
});

function formatLocalDate(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function todayDateString() {
  return formatLocalDate(new Date());
}

function openCommitFilterDatePicker() {
  commitFilterDatePickerMonth.value =
    commitFilterDate.value.slice(0, 7) || todayDateString().slice(0, 7);
  commitFilterDatePickerOpen.value = !commitFilterDatePickerOpen.value;
}

function shiftCommitFilterDatePickerMonth(offset: number) {
  const month =
    commitFilterDatePickerMonth.value || todayDateString().slice(0, 7);
  const [yearText, monthText] = month.split("-");
  const next = new Date(Number(yearText), Number(monthText) - 1 + offset, 1);
  commitFilterDatePickerMonth.value = formatLocalDate(next).slice(0, 7);
}

function selectCommitFilterDate(value: string) {
  commitFilterDate.value = value;
  commitFilterDatePickerOpen.value = false;
}

function clearCommitFilterDate() {
  commitFilterDate.value = "";
  commitFilterDatePickerOpen.value = false;
}

type BranchDivergence = {
  ahead: number;
  behind: number;
};

function normalizedCommitRefs(commit: { refs: string[] }) {
  return commit.refs.flatMap((ref) =>
    ref
      .replace(/^HEAD ->\s*/, "")
      .split(",")
      .map((item) => item.trim())
      .map((item) => item.replace(/^tag:\s*/, ""))
      .filter(Boolean),
  );
}

function commitHashForRef(refName: string) {
  return realGitTreeCommits(data.value?.commits ?? []).find((commit) =>
    normalizedCommitRefs(commit).includes(refName),
  )?.hash;
}

function collectReachableCommitHashes(
  startHash: string,
  commitRows = realGitTreeCommits(data.value?.commits ?? []),
) {
  const commits = new Map(commitRows.map((commit) => [commit.hash, commit]));
  const visited = new Set<string>();
  const stack = [startHash];

  while (stack.length) {
    const hash = stack.pop();
    if (!hash || visited.has(hash)) continue;
    visited.add(hash);
    commits.get(hash)?.parents.forEach((parent) => {
      if (parent && !visited.has(parent)) stack.push(parent);
    });
  }

  return visited;
}

function branchDivergence(branchName: string): BranchDivergence {
  return localBranchDivergences.value[branchName] ?? { ahead: 0, behind: 0 };
}

function flattenBranchTree(nodes: GitTreeBranchNode[], prefix = ""): string[] {
  return nodes.flatMap((node) => {
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    return node.children.length
      ? flattenBranchTree(node.children, path)
      : [path];
  });
}

function normalizeGitBranchName(branch: string) {
  return branch.replace(/^remotes\//, "").trim();
}

function displayGitBranchName(branch: string) {
  return branch.replace(/^origin\//, "").trim();
}

function normalizeTrackRemoteBranchName(branch: string) {
  return normalizeGitBranchName(branch)
    .replace(/^refs\/remotes\//, "")
    .replace(/^remotes\//, "")
    .trim();
}

function trackRemoteBranchShortName(branch: string) {
  const normalized = normalizeTrackRemoteBranchName(branch);
  const { branch: shortName } = splitRemoteBranchName(normalized);
  return shortName;
}

function isCurrentTrackRemoteBranch(branch: string) {
  const currentUpstream = normalizeTrackRemoteBranchName(
    trackRemoteBranchDialog.value.currentUpstream,
  );
  const candidate = normalizeTrackRemoteBranchName(branch);
  if (!currentUpstream || !candidate) return false;
  if (currentUpstream === candidate) return true;

  const currentRemote = splitRemoteBranchName(currentUpstream).remote;
  const candidateRemote = splitRemoteBranchName(candidate).remote;
  return (
    currentRemote === candidateRemote &&
    trackRemoteBranchShortName(currentUpstream) ===
      trackRemoteBranchShortName(candidate)
  );
}

const currentBranchDivergence = computed(() =>
  branchDivergence(selectedBranchName.value || data.value?.currentBranch || ""),
);
const branchDivergences = computed<Record<string, BranchDivergence>>(() =>
  Object.fromEntries(
    localBranchItems.value.map((branch) => [branch, branchDivergence(branch)]),
  ),
);

const untrackedLocalBranches = computed<Record<string, boolean>>(() =>
  Object.fromEntries(
    localBranchItems.value.map((branch) => [
      branch,
      Object.prototype.hasOwnProperty.call(
        localBranchUpstreams.value,
        branch,
      ) && (localBranchUpstreams.value[branch] ?? "") === "",
    ]),
  ),
);

const localBranchItems = computed(() => {
  const branches = data.value?.localBranches?.length
    ? data.value.localBranches
    : flattenBranchTree(data.value?.branches ?? []);
  return Array.from(new Set(branches.filter(Boolean))).sort((a, b) =>
    a.localeCompare(b),
  );
});

const pullRemoteBranchItems = computed(() => {
  const remoteBranches = data.value?.remoteBranches ?? [];
  return Array.from(
    new Set(
      remoteBranches
        .map((branch) =>
          normalizeGitBranchName(branch).replace(/^origin\//, ""),
        )
        .filter((branch) => branch && branch !== "origin"),
    ),
  );
});

const pushBranchItems = computed(() => {
  const locals = localBranchItems.value;
  return locals.length ? locals : (data.value?.localBranches ?? []);
});

type DeletableBranchItem = {
  key: string;
  name: string;
  label: string;
  type: "local" | "remote";
  remote: string;
  remoteBranch: string;
  current: boolean;
};

function splitRemoteBranchName(branch: string) {
  const normalized = normalizeGitBranchName(branch);
  const [remote = "origin", ...rest] = normalized.split("/").filter(Boolean);
  return {
    remote: rest.length ? remote : "origin",
    branch: rest.length ? rest.join("/") : normalized,
  };
}

function localBranchNameFromRemoteBranch(branch: string, remote = "origin") {
  const normalized = normalizeGitBranchName(branch);
  const remotePrefix = `${remote}/`;
  return normalized.startsWith(remotePrefix)
    ? normalized.slice(remotePrefix.length)
    : normalized;
}

const remoteBranchItems = computed(() =>
  Array.from(
    new Set(
      (data.value?.remoteBranches ?? [])
        .map((branch) => normalizeGitBranchName(branch))
        .filter((branch) => branch && !branch.endsWith("/HEAD")),
    ),
  ).sort((a, b) => a.localeCompare(b)),
);

const filteredTrackRemoteBranchItems = computed(() =>
  filterBranchOptions(remoteBranchItems.value, trackRemoteBranchSearch.value),
);

const deletableBranchItems = computed<DeletableBranchItem[]>(() => {
  const localItems = localBranchItems.value.filter(Boolean).map((branch) => ({
    key: `local:${branch}`,
    name: branch,
    label: branch,
    type: "local" as const,
    remote: "origin",
    remoteBranch: getRemoteBranchForLocal(branch),
    current: branch === data.value?.currentBranch,
  }));
  const remoteItems = remoteBranchItems.value.map((branch) => {
    const remoteMeta = splitRemoteBranchName(branch);
    return {
      key: `remote:${branch}`,
      name: branch,
      label: branch,
      type: "remote" as const,
      remote: remoteMeta.remote,
      remoteBranch: remoteMeta.branch,
      current: false,
    };
  });
  return [...localItems, ...remoteItems];
});

function isValidBranchName(branchName: string) {
  const value = branchName.trim();
  return Boolean(
    value &&
    !value.startsWith("-") &&
    !value.endsWith("/") &&
    !value.includes("..") &&
    !value.includes("//") &&
    !/[\\s~^:?*[\\]\\\\]/.test(value),
  );
}

const canCreateBranch = computed(() => {
  const branchName = branchManageDialog.value.newBranchName.trim();
  return (
    isValidBranchName(branchName) &&
    !localBranchItems.value.includes(branchName)
  );
});

const selectedDeleteBranchCount = computed(
  () =>
    deletableBranchItems.value.filter(
      (branch) => branchManageDialog.value.selectedDeleteBranches[branch.key],
    ).length,
);

/** 确认弹窗里真正要删的分支列表（快照，之后列表刷新也不会丢） */
const deleteConfirmBranches = computed(
  () => branchDeleteConfirmDialog.value.branches,
);

/** 弹窗里那批分支中，是否有被保护的（当前分支不能删） */
const deleteConfirmBlockedBranches = computed(() =>
  deleteConfirmBranches.value.filter((branch) => isProtectedLocalBranch(branch)),
);

const deleteConfirmBlocked = computed(
  () => deleteConfirmBlockedBranches.value.length > 0,
);

/** 本地分支的删除勾选项文案：多选时逐行展示「远端/分支」，单条时沿用原整句 */
const deleteConfirmHasLocalBranches = computed(() =>
  deleteConfirmBranches.value.some((branch) => branch.type === "local"),
);

const mergeBranchItems = computed(() => {
  const currentBranch =
    selectedBranchName.value || data.value?.currentBranch || "";
  // 本地分支：全部本地分支，排除当前分支（本地分支为纯名称，如 dev / feature/x）
  const localBranches = localBranchItems.value.filter(
    (branch) => branch && branch !== currentBranch,
  );
  // 远端分支：沿用原有过滤（排除当前分支、origin/HEAD 与含子分支的组节点），
  // 保留 origin/ 前缀以与本地分支名称区分。
  const remoteBranchNames = data.value?.remoteBranches ?? [];
  const remoteBranches = Array.from(
    new Set(
      remoteBranchNames.filter((branch) => {
        if (!branch || branch === currentBranch || branch === "origin/HEAD") {
          return false;
        }
        const hasChildBranch = remoteBranchNames.some(
          (otherBranch) =>
            otherBranch !== branch && otherBranch.startsWith(`${branch}/`),
        );
        return !hasChildBranch;
      }),
    ),
  ).sort((a, b) => a.localeCompare(b));
  // 合并本地 + 远端来源，本地分支在前、远端分支在后，去重后返回。
  return Array.from(new Set([...localBranches, ...remoteBranches]));
});

// 判断某个合并来源是否为本地分支（本地分支名在 localBranchItems 中）。
function mergeSourceIsLocal(branch: string) {
  return localBranchItems.value.includes(branch);
}

// 合并来源的显示名：远端保留 origin/ 前缀以便与本地同名分支区分，本地直接显示分支名。
function mergeSourceDisplayName(branch: string) {
  return branch || "";
}

// 合并来源的小标签：本地显示「本地」，远端显示其 remote 名（如 origin）。
function mergeSourceSmallLabel(branch: string) {
  if (mergeSourceIsLocal(branch)) return "本地";
  const { remote } = splitRemoteBranchName(branch);
  return remote || "远端";
}

function filterBranchOptions(
  branches: string[],
  keyword: string,
  options: { displayNameOf?: (branch: string) => string } = {},
) {
  const normalizedKeyword = keyword.trim().toLowerCase();
  if (!normalizedKeyword) return branches;
  const displayNameOf = options.displayNameOf ?? displayGitBranchName;
  return branches.filter((branch) => {
    const label = displayNameOf(branch).toLowerCase();
    return (
      label.includes(normalizedKeyword) ||
      branch.toLowerCase().includes(normalizedKeyword)
    );
  });
}

const filteredPullRemoteBranchItems = computed(() =>
  filterBranchOptions(
    pullRemoteBranchItems.value,
    pullRemoteBranchSearch.value,
  ),
);

const filteredMergeGitTreeDialogBranches = computed(() =>
  filterBranchOptions(
    mergeGitTreeDialog.value.branches,
    mergeGitTreeDialogSearch.value,
  ),
);

const pullRemoteBranchSelectedLabel = computed(
  () =>
    displayGitBranchName(pullGitTreeDialog.value.remoteBranch) ||
    gt("dialogs.pullRemoteBranch"),
);

const mergeGitTreeDialogSelectedLabel = computed(
  () =>
    mergeSourceDisplayName(mergeGitTreeDialog.value.sourceBranch) ||
    gt("dialogs.mergeFromBranch"),
);

const filteredMergeVersionBranchNames = computed(() =>
  filterBranchOptions(localBranchNames.value, mergeVersionBranchSearch.value),
);
const mergeVersionBranchFilterLabel = computed(
  () => mergeVersionBranchFilter.value || gt("filters.allBranches"),
);
const filteredMergeVersionCommits = computed(() => {
  const commits = mergeGitTreeDialog.value.commits;
  const branchName = mergeVersionBranchFilter.value.trim();
  if (!branchName) return commits;

  const headCommit = commits.find((commit) =>
    commitBelongsToBranch(commit, branchName),
  );
  if (!headCommit) return [];

  const reachable = collectReachableCommitHashes(headCommit.hash, commits);
  return commits.filter((commit) => reachable.has(commit.hash));
});

function openPullRemoteBranchMenu() {
  if (pullGitTreeDialogLoading.value) return;
  pullRemoteBranchMenuOpen.value = true;
  pullRemoteBranchSearch.value = "";
  void nextTick(() => {
    pullRemoteBranchSearchInputRef.value?.focus();
  });
}

function closePullRemoteBranchMenu() {
  pullRemoteBranchMenuOpen.value = false;
  pullRemoteBranchSearch.value = "";
  pullRemoteBranchSearchInputRef.value = null;
}

function togglePullRemoteMenu() {
  if (pullGitTreeDialogLoading.value) return;
  pullRemoteBranchMenuOpen.value = false;
  pullRemoteMenuOpen.value = !pullRemoteMenuOpen.value;
}

function selectPullRemote(remote: string) {
  pullGitTreeDialog.value.remote = remote;
  pullRemoteMenuOpen.value = false;
}

function selectPullRemoteBranch(branch: string) {
  pullGitTreeDialog.value.remoteBranch = branch;
  closePullRemoteBranchMenu();
}

function openMergeGitTreeDialogMenu() {
  if (mergeGitTreeDialogLoading.value) return;
  mergeGitTreeDialogMenuOpen.value = true;
  mergeGitTreeDialogSearch.value = "";
  void nextTick(() => {
    mergeGitTreeDialogSearchInputRef.value?.focus();
  });
}

function closeMergeGitTreeDialogMenu() {
  mergeGitTreeDialogMenuOpen.value = false;
  mergeGitTreeDialogSearch.value = "";
}

function selectMergeGitTreeDialogBranch(branch: string) {
  mergeGitTreeDialog.value.sourceBranch = branch;
  closeMergeGitTreeDialogMenu();
}

function openMergeVersionBranchMenu() {
  if (mergeGitTreeDialogLoading.value) return;
  mergeVersionBranchMenuOpen.value = true;
  mergeVersionBranchSearch.value = "";
  void nextTick(() => {
    mergeVersionBranchSearchInputRef.value?.focus();
  });
}

function closeMergeVersionBranchMenu() {
  mergeVersionBranchMenuOpen.value = false;
  mergeVersionBranchSearch.value = "";
}

function selectMergeVersionBranch(branchName: string) {
  mergeVersionBranchFilter.value = branchName;
  if (branchName) {
    const headCommit = mergeGitTreeDialog.value.commits.find((commit) =>
      commitBelongsToBranch(commit, branchName),
    );
    mergeGitTreeDialog.value.sourceCommit = headCommit?.hash ?? "";
  }
  closeMergeVersionBranchMenu();
}

function scrollMergeVersionCommitRowIntoView(hash: string) {
  const container = mergeVersionCommitListRef.value;
  if (!container) return;
  const target = Array.from(
    container.querySelectorAll<HTMLElement>("[data-merge-version-commit-hash]"),
  ).find((element) => element.dataset.mergeVersionCommitHash === hash);
  target?.scrollIntoView({
    behavior: "auto",
    block: "center",
    inline: "nearest",
  });
}

async function searchMergeVersionByHash() {
  const project = activeProject.value;
  const hash = mergeVersionHashSearch.value.trim();
  if (!project || !hash || mergeVersionHashSearchLoading.value) return;
  if (mergeGitTreeDialog.value.activeTab !== "version") return;

  // 若目标 commit 已存在于当前已加载的版本列表中，直接平滑滚动过去，避免重新加载。
  // 支持任意位置、无视大小写的子串模糊匹配（不限于前缀）。
  const needle = hash.toLowerCase();
  const existingCommit = realGitTreeCommits(
    mergeGitTreeDialog.value.commits,
  ).find((commit) => commit.hash.toLowerCase().includes(needle));
  if (existingCommit?.hash) {
    mergeGitTreeDialog.value.sourceCommit = existingCommit.hash;
    await nextTick();
    await sleep();
    scrollMergeVersionCommitRowIntoView(existingCommit.hash);
    return;
  }

  mergeVersionHashSearchLoading.value = true;
  const abortTick = beginGitTreeAbortScope();
  try {
    // 未在当前已加载列表中，使用 git 完整历史搜索：加载目标 commit 前后各 50 条，居中显示。
    const result = await bridge.agent.getGitTreeCommitLogAroundRef(
      project.projectId,
      hash,
      50,
      50,
    );
    // 切换项目时该读取会被中止：丢弃结果，避免旧项目数据回填。
    if (isGitTreeAborted(abortTick)) return;
    if (!result.selectedCommit?.hash) {
      mergeVersionHashSearch.value = "";
      return;
    }
    const targetCommit = result.selectedCommit;
    const mergeCommits = realGitTreeCommits(result.commits);
    const targetIndex = mergeCommits.findIndex(
      (commit) => commit.hash === targetCommit.hash,
    );
    if (targetIndex < 0) {
      mergeVersionHashSearch.value = "";
      return;
    }
    // 搜索结果替换当前版本列表，并清空分支筛选，确保目标版本可见、可选中。
    mergeVersionBranchFilter.value = "";
    mergeVersionBranchMenuOpen.value = false;
    mergeGitTreeDialog.value.commits = mergeCommits;
    mergeGitTreeDialog.value.sourceCommit = targetCommit.hash;
    await nextTick();
    await sleep();
    scrollMergeVersionCommitRowIntoView(targetCommit.hash);
  } finally {
    if (!isGitTreeAborted(abortTick)) mergeVersionHashSearchLoading.value = false;
  }
}

function getRemoteBranchForLocal(localBranch: string) {
  const remoteBranches = data.value?.remoteBranches ?? [];
  const exact = remoteBranches.find((item) => item === `origin/${localBranch}`);
  if (exact) return exact.replace(/^origin\//, "");

  const matched = remoteBranches.find((item) =>
    item.endsWith(`/${localBranch}`),
  );
  if (matched) return matched.replace(/^[^/]+\//, "");

  return localBranch;
}

function pushBranchTrackingState(localBranch: string) {
  const upstreams = pushGitTreeDialog.value.branchUpstreams;
  if (!Object.prototype.hasOwnProperty.call(upstreams, localBranch)) {
    return null;
  }

  const remote = pushGitTreeDialog.value.remote || "origin";
  const upstream = normalizeTrackRemoteBranchName(upstreams[localBranch] || "");
  return upstream === `${remote}/${localBranch}`;
}

function pushBranchTracksSameRemoteBranch(localBranch: string) {
  return pushBranchTrackingState(localBranch) === true;
}

function pushBranchTrackingLabel(localBranch: string) {
  const trackingState = pushBranchTrackingState(localBranch);
  if (trackingState === null) return "-";
  return trackingState ? gt("dialogs.trackingYes") : gt("dialogs.trackingNo");
}

async function loadPushBranchUpstreams(branches: string[]) {
  const project = activeProject.value;
  if (!project || !branches.length) return;
  const projectId = project.projectId;
  const visibleAtStart = pushGitTreeDialog.value.visible;
  const result = await bridge.agent
    .getGitTreeAllBranchUpstreams(projectId, branches)
    .catch(() => ({ items: [] }));
  const upstreamEntries = (result.items ?? []).map((item) => [
    item.branch,
    item.upstream || "",
  ] as const);
  // 期间若已切换项目或弹窗已关闭：丢弃回包，避免旧项目的跟踪信息写入新项目弹窗。
  if (
    !visibleAtStart ||
    !pushGitTreeDialog.value.visible ||
    activeProjectId.value !== projectId
  )
    return;
  pushGitTreeDialog.value = {
    ...pushGitTreeDialog.value,
    branchUpstreams: Object.fromEntries(upstreamEntries),
  };
}

function clearPullGitTreeDialogTimer() {
  if (pullGitTreeDialogTimer.value !== null) {
    window.clearTimeout(pullGitTreeDialogTimer.value);
    pullGitTreeDialogTimer.value = null;
  }
}

function clearPushGitTreeDialogTimer() {
  if (pushGitTreeDialogTimer.value !== null) {
    window.clearTimeout(pushGitTreeDialogTimer.value);
    pushGitTreeDialogTimer.value = null;
  }
}

function clearMergeGitTreeDialogTimer() {
  if (mergeGitTreeDialogTimer.value !== null) {
    window.clearTimeout(mergeGitTreeDialogTimer.value);
    mergeGitTreeDialogTimer.value = null;
  }
}

function clearBranchManageDialogTimer() {
  if (branchManageDialogTimer.value !== null) {
    window.clearTimeout(branchManageDialogTimer.value);
    branchManageDialogTimer.value = null;
  }
}

function clearRemoteBranchCheckoutDialogTimer() {
  if (remoteBranchCheckoutDialogTimer.value !== null) {
    window.clearTimeout(remoteBranchCheckoutDialogTimer.value);
    remoteBranchCheckoutDialogTimer.value = null;
  }
}

function openBranchManageDialog(tab: "create" | "delete" = "create") {
  clearBranchManageDialogTimer();
  branchManageDialog.value = {
    visible: true,
    activeTab: tab,
    newBranchName: "",
    checkoutNewBranch: true,
    selectedDeleteBranches: Object.fromEntries(
      deletableBranchItems.value.map((branch) => [branch.key, false]),
    ),
    message: "",
  };
}

function closeBranchManageDialog() {
  if (branchManageDialogLoading.value) return;
  clearBranchManageDialogTimer();
  branchManageDialog.value.visible = false;
}

function switchBranchManageTab(tab: "create" | "delete") {
  clearBranchManageDialogTimer();
  branchManageDialog.value.activeTab = tab;
  branchManageDialog.value.message = "";
}

function toggleDeleteBranch(branch: DeletableBranchItem) {
  branchManageDialog.value = {
    ...branchManageDialog.value,
    selectedDeleteBranches: {
      ...branchManageDialog.value.selectedDeleteBranches,
      [branch.key]:
        !branchManageDialog.value.selectedDeleteBranches[branch.key],
    },
  };
}

async function confirmCreateBranch() {
  const project = activeProject.value;
  const branchName = branchManageDialog.value.newBranchName.trim();
  if (!project || branchManageDialogLoading.value) return;
  if (!canCreateBranch.value) {
    branchManageDialog.value.message = !isValidBranchName(branchName)
      ? gt("messages.invalidBranchName")
      : gt("messages.branchExists");
    return;
  }

  const abortTick = beginGitTreeAbortScope();
  branchManageDialogLoading.value = true;
  branchManageDialog.value.message = gt("messages.creatingBranch");
  try {
    await bridge.agent.switchGitBranch(
      project.projectId,
      branchName,
      selectedBranchName.value || data.value?.currentBranch || undefined,
    );
    if (!branchManageDialog.value.checkoutNewBranch) {
      const previousBranch =
        selectedBranchName.value || data.value?.currentBranch || "";
      if (previousBranch && previousBranch !== branchName) {
        await bridge.agent.switchGitBranch(project.projectId, previousBranch);
      }
    }
    branchManageDialog.value.message = gt("messages.createBranchSuccess");

    branchManageDialogLoading.value = false;
    clearBranchManageDialogTimer();
    branchManageDialogTimer.value = window.setTimeout(() => {
      branchManageDialogTimer.value = null;
      closeBranchManageDialog();
      scrollSelectedBranchIntoView();
    }, 300);

    // 写入类操作本身不中止；但若期间已切换项目，跳过收尾刷新，避免旧项目请求覆盖新项目。
    if (isGitTreeAborted(abortTick)) return;
    await loadGitTree("", "", { detailOnly: true });
    if (branchManageDialog.value.checkoutNewBranch) {
      selectedBranchName.value = branchName;
    }
  } catch (e) {
    branchManageDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    branchManageDialogLoading.value = false;
  }
}

function isProtectedLocalBranch(branch: DeletableBranchItem) {
  if (branch.type !== "local") return false;
  const branchName = branch.name.trim();
  const currentBranch = data.value?.currentBranch?.trim() || "";
  return Boolean(branchName && branchName === currentBranch);
}

/**
 * 打开删除确认弹窗。
 * 单个（右键菜单）与批量（勾选后点删除）走同一个入口，区别只在传入的列表长度。
 */
function openBranchDeleteConfirmDialog(
  branchOrBranches: DeletableBranchItem | DeletableBranchItem[],
) {
  const branches = (
    Array.isArray(branchOrBranches) ? branchOrBranches : [branchOrBranches]
  ).filter(Boolean);
  if (!branches.length) return;
  const blockedBranches = branches.filter((branch) =>
    isProtectedLocalBranch(branch),
  );
  branchDeleteConfirmDialog.value = {
    visible: true,
    branches,
    force: true,
    deleteRemote: true,
    message: blockedBranches.length
      ? gt("messages.cannotDeleteCurrentBranch", {
          branch: blockedBranches.map((branch) => branch.name).join("、"),
        })
      : "",
  };
}

function closeBranchDeleteConfirmDialog() {
  if (branchDeleteConfirmLoading.value) return;
  branchDeleteConfirmDialog.value.visible = false;
}

async function confirmBranchDelete() {
  const project = activeProject.value;
  const branches = branchDeleteConfirmDialog.value.branches.filter(
    (branch) => branch.name.trim(),
  );
  if (!project || branchDeleteConfirmLoading.value || !branches.length) return;
  if (deleteConfirmBlocked.value) {
    branchDeleteConfirmDialog.value.message = gt(
      "messages.cannotDeleteCurrentBranch",
      {
        branch: deleteConfirmBlockedBranches.value
          .map((branch) => branch.name)
          .join("、"),
      },
    );
    return;
  }

  const abortTick = beginGitTreeAbortScope();
  branchDeleteConfirmLoading.value = true;
  branchDeleteConfirmDialog.value.message = gt("messages.deletingBranches", {
    count: branches.length,
  });
  const deletedBranches: string[] = [];
  const failures: string[] = [];
  let singleRemoteOnly = false;
  let singleRemoteDeleted = false;
  try {
    // 逐个删除：一个失败不影响其余分支，失败原因最后一起列出。
    // 一次可能勾了几十个分支，因此每删一个都刷新一次进度文案。
    for (let index = 0; index < branches.length; index += 1) {
      const branch = branches[index];
      if (isGitTreeAborted(abortTick)) break;
      if (branches.length > 1) {
        branchDeleteConfirmDialog.value.message = gt(
          "messages.deletingBranchesProgress",
          {
            current: index + 1,
            total: branches.length,
            branch: branch.name,
          },
        );
      }
      const isRemoteOnly = branch.type === "remote";
      const branchName = branch.name.trim();
      const remoteBranch = branch.remoteBranch?.trim() || branchName;
      try {
        const result = await bridge.agent.deleteGitBranch(project.projectId, {
          branch: isRemoteOnly ? remoteBranch : branchName,
          force: branchDeleteConfirmDialog.value.force,
          deleteRemote: isRemoteOnly
            ? true
            : branchDeleteConfirmDialog.value.deleteRemote,
          remoteOnly: isRemoteOnly,
          remote: branch.remote || "origin",
        });
        deletedBranches.push(branchName);
        singleRemoteOnly = isRemoteOnly;
        singleRemoteDeleted = result.remoteDeleted === true;
      } catch (e) {
        failures.push(
          `${branchName}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    branchManageDialog.value.selectedDeleteBranches = Object.fromEntries(
      deletableBranchItems.value.map((item) => [item.key, false]),
    );

    // 期间若已切换项目，跳过收尾刷新，避免旧项目请求覆盖新项目。
    if (isGitTreeAborted(abortTick)) {
      branchDeleteConfirmDialog.value.message = "";
      branchDeleteConfirmLoading.value = false;
      closeBranchDeleteConfirmDialog();
      return;
    }
    await loadGitTree("", "", { detailOnly: true });

    if (!deletedBranches.length && !failures.length) {
      // 一个都没删（列表已变），不要把「已删除 0 个分支」当结果展示。
      branchDeleteConfirmDialog.value.message = gt(
        "messages.selectBranchToDelete",
      );
      return;
    }

    branchDeleteConfirmDialog.value.message = failures.length
      ? gt("messages.deleteBranchesDoneWithFailure", {
          success: deletedBranches.length,
          failed: failures.length,
          messages: failures.join("\n"),
        })
      : deletedBranches.length === 1
        ? singleRemoteOnly
          ? gt("messages.deletedRemoteBranch", { branch: deletedBranches[0] })
          : singleRemoteDeleted
            ? gt("messages.deletedBranchWithRemote", {
                branch: deletedBranches[0],
              })
            : gt("messages.deletedBranch", { branch: deletedBranches[0] })
        : gt("messages.deletedBranches", {
            count: deletedBranches.length,
          });

    // 有失败时把弹窗留在原地，让用户看到哪几个没删掉；
    // 全部成功才自动关闭（先置 loading=false 再排定时器，否则 0ms 定时器
    // 会被 closeBranchDeleteConfirmDialog 的 loading 守卫拦截）。
    if (!failures.length) {
      branchDeleteConfirmLoading.value = false;
      clearBranchManageDialogTimer();
      branchManageDialogTimer.value = window.setTimeout(() => {
        branchManageDialogTimer.value = null;
        closeBranchDeleteConfirmDialog();
        closeBranchManageDialog();
      }, 300);
    }
  } catch (e) {
    branchDeleteConfirmDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    branchDeleteConfirmLoading.value = false;
  }
}

async function confirmDeleteBranches() {
  const branches = deletableBranchItems.value.filter(
    (branch) => branchManageDialog.value.selectedDeleteBranches[branch.key],
  );
  if (!branches.length) {
    branchManageDialog.value.message = gt("messages.selectBranchToDelete");
    return;
  }

  openBranchDeleteConfirmDialog(branches);
}

function openPullGitTreeDialog() {
  clearPullGitTreeDialogTimer();
  const branch = selectedBranchName.value || data.value?.currentBranch || "";
  pullRemoteBranchMenuOpen.value = false;
  pullRemoteMenuOpen.value = false;
  pullRemoteBranchSearch.value = "";
  pullGitTreeDialog.value = {
    visible: true,
    remote: "origin",
    remoteBranch: pullRemoteBranchItems.value.includes(branch)
      ? branch
      : (pullRemoteBranchItems.value[0] ?? branch),
    localBranch: branch,
    message: "",
  };
}

function closePullGitTreeDialog() {
  if (pullGitTreeDialogLoading.value) return;
  clearPullGitTreeDialogTimer();
  closePullRemoteBranchMenu();
  pullRemoteMenuOpen.value = false;
  pullGitTreeDialog.value.visible = false;
}

/**
 * 「关闭」按钮：与单纯关闭弹窗不同，它会**结束正在进行的拉取任务**。
 * - 渲染层：代号自增，让在途的那次 confirmPullGitTree 立刻作废；
 * - 主进程：让 pullRemoteBranch 以 AbortError 结束，并通知 worker
 *   在下一个检查点停下正在跑的 fetch / checkout / merge。
 * 取消不会回滚已完成的部分（与命令行 Ctrl-C 中断 pull 一致），
 * 因此关闭后不展示「失败」，而是提示已结束本次拉取任务。
 */
async function closePullGitTreeDialogAndAbort() {
  const projectId = activeProjectId.value || undefined;
  const wasLoading = pullGitTreeDialogLoading.value;
  clearPullGitTreeDialogTimer();
  closePullRemoteBranchMenu();
  pullRemoteMenuOpen.value = false;
  pullGitTreeDialog.value.visible = false;

  if (!wasLoading) return;

  pullGitTreeRunSeq += 1;
  pullGitTreeDialog.value.message = "";
  pullGitTreeDialogLoading.value = false;
  try {
    await bridge.agent.abortGitTreePull(projectId);
  } catch {
    // 拉取任务可能已经自己结束，取消失败无需打扰用户。
  }
  if (wasLoading) toast.show(gt("messages.pullAborted"), "info", 2400);
}

function openPushGitTreeDialog() {
  clearPushGitTreeDialogTimer();
  const defaultBranch =
    selectedBranchName.value || data.value?.currentBranch || "";
  const selectedBranches = Object.fromEntries(
    pushBranchItems.value.map((branch) => [branch, branch === defaultBranch]),
  );
  const branches = pushBranchItems.value;
  pushGitTreeDialog.value = {
    visible: true,
    remote: "origin",
    branches,
    selectedBranches,
    branchUpstreams: {},
    message: "",
  };
  void loadPushBranchUpstreams(branches);
  void scrollPushDialogSelectedBranchIntoView(defaultBranch);
}

async function scrollPushDialogSelectedBranchIntoView(branchName?: string) {
  const targetBranch =
    branchName ||
    pushGitTreeDialog.value.branches.find(
      (branch) => pushGitTreeDialog.value.selectedBranches[branch],
    ) ||
    "";
  if (!targetBranch) return;

  await nextTick();
  await sleep();

  const container = pushBranchTableRef.value;
  if (!container || !pushGitTreeDialog.value.visible) return;
  const target = Array.from(
    container.querySelectorAll<HTMLElement>("[data-push-branch]"),
  ).find((element) => element.dataset.pushBranch === targetBranch);
  target?.scrollIntoView({
    behavior: "auto",
    block: "center",
    inline: "nearest",
  });
}

function closePushGitTreeDialog() {
  if (pushGitTreeDialogLoading.value) return;
  clearPushGitTreeDialogTimer();
  pushBranchTableRef.value = null;
  pushGitTreeDialog.value.visible = false;
}

function syncMergeVersionCommitsFromHistory() {
  if (!mergeGitTreeDialog.value.visible) return;
  mergeGitTreeDialog.value.commits = realGitTreeCommits(
    data.value?.commits ?? [],
  );
}

function mergeGitErrorHint(message: string) {
  const normalized = message.toLowerCase();
  const rules: Array<{ patterns: RegExp[]; key: string }> = [
    {
      patterns: [
        /you have unmerged paths/,
        /you have unmerged files/,
        /unresolved conflict/,
        /fix conflicts and then commit/,
        /merging is not possible because you have unmerged files/,
      ],
      key: "gitErrors.mergeConflict",
    },
    {
      patterns: [
        /your local changes.*would be overwritten by merge/s,
        /commit your changes or stash them before you merge/,
        /please commit your changes or stash them/,
        /would be overwritten by merge/,
      ],
      key: "gitErrors.localChanges",
    },
    {
      patterns: [
        /you have not concluded your merge/,
        /merge_head exists/,
        /cannot do a partial commit during a merge/,
      ],
      key: "gitErrors.mergeInProgress",
    },
    {
      patterns: [/refusing to merge unrelated histories/],
      key: "gitErrors.unrelatedHistories",
    },
    {
      patterns: [
        /not something we can merge/,
        /bad object/,
        /unknown revision/,
        /invalid object name/,
        /couldn't find remote ref/,
        /not a valid object name/,
      ],
      key: "gitErrors.refNotFound",
    },
    {
      patterns: [
        /authentication failed/,
        /permission denied \(publickey\)/,
        /could not read from remote repository/,
        /repository not found/,
        /access denied/,
        /http basic: access denied/,
      ],
      key: "gitErrors.authentication",
    },
    {
      patterns: [
        /cannot lock ref/,
        /unable to create .*\.lock/,
        /another git process seems to be running/,
        /index\.lock.*file exists/,
      ],
      key: "gitErrors.locked",
    },
    {
      patterns: [/not a git repository/],
      key: "gitErrors.notRepository",
    },
  ];
  const matched = rules.find((rule) =>
    rule.patterns.some((pattern) => pattern.test(normalized)),
  );
  return gt(matched?.key ?? "gitErrors.generic");
}

function openMergeGitTreeDialog() {
  clearMergeGitTreeDialogTimer();
  const currentBranch =
    selectedBranchName.value || data.value?.currentBranch || "";
  const branches = mergeBranchItems.value.filter(
    (branch) => branch !== currentBranch,
  );
  mergeGitTreeDialog.value = {
    visible: true,
    activeTab: "version",
    sourceBranch: branches.includes(currentBranch)
      ? currentBranch
      : (branches[0] ?? ""),
    sourceCommit: selectedCommitHash.value || "",
    branches,
    commits: realGitTreeCommits(data.value?.commits ?? []),
    message: "",
    errorHint: "",
  };
  mergeVersionCommitListLoading.value = false;
  mergeVersionBranchFilter.value = "";
  mergeVersionBranchMenuOpen.value = false;
  mergeVersionBranchSearch.value = "";
  mergeVersionBranchSearchInputRef.value = null;
  mergeGitTreeDialogMenuOpen.value = false;
  mergeGitTreeDialogSearch.value = "";
  mergeGitTreeDialogSearchInputRef.value = null;
  mergeVersionHashSearch.value = "";
  mergeVersionHashSearchLoading.value = false;
}

function closeMergeGitTreeDialog() {
  if (mergeGitTreeDialogLoading.value) return;
  clearMergeGitTreeDialogTimer();
  closeMergeGitTreeDialogMenu();
  closeMergeVersionBranchMenu();
  mergeVersionCommitListLoading.value = false;
  mergeGitTreeDialog.value.visible = false;
}

async function loadMoreMergeVersionCommits() {
  if (
    mergeVersionCommitListLoading.value ||
    !mergeGitTreeDialog.value.visible ||
    mergeGitTreeDialog.value.activeTab !== "version" ||
    !commitLogHasMore.value
  ) {
    return;
  }

  mergeVersionCommitListLoading.value = true;
  try {
    const loaded = await loadMoreGitTreeCommitLog({ direction: "after" });
    if (loaded) syncMergeVersionCommitsFromHistory();
  } finally {
    mergeVersionCommitListLoading.value = false;
  }
}

function handleMergeVersionCommitListScroll(event: Event) {
  const target = event.currentTarget as HTMLElement | null;
  if (!target) return;
  const bottomDistance =
    target.scrollHeight - target.scrollTop - target.clientHeight;
  if (bottomDistance <= 80) {
    void loadMoreMergeVersionCommits();
  }
}

function togglePushDialogBranch(branch: string) {
  pushGitTreeDialog.value = {
    ...pushGitTreeDialog.value,
    selectedBranches: {
      ...pushGitTreeDialog.value.selectedBranches,
      [branch]: !pushGitTreeDialog.value.selectedBranches[branch],
    },
  };
}

async function confirmPullGitTree() {
  const project = activeProject.value;
  if (!project || pullGitTreeDialogLoading.value) return;
  const runSeq = ++pullGitTreeRunSeq;
  const isPullAbortedByUser = () => runSeq !== pullGitTreeRunSeq;
  pullGitTreeDialogLoading.value = true;
  pullGitTreeDialog.value.message = gt("messages.pulling");
  const abortTick = beginGitTreeAbortScope();
  try {
    const result = await bridge.agent.pullGitTree(project.projectId, {
      remote: pullGitTreeDialog.value.remote,
      remoteBranch: pullGitTreeDialog.value.remoteBranch,
      localBranch: pullGitTreeDialog.value.localBranch,
    });
    // 用户已点「关闭」结束本次拉取任务：丢弃回包，既不刷新界面也不展示结果。
    if (isPullAbortedByUser()) return;
    // console.log('result', result);
    data.value = {
      ...data.value!,
      ...result.summary,
    };
    pullGitTreeDialog.value.message =
      result.message || gt("messages.pullSuccess");

    // 更新当前选中的commit hash为拉取后的分支的最新commit hash
    const remoteBranch = `${result?.remote}/${result.remoteBranch}`;
    const targetCommit = defaultCommitForBranch(data.value, remoteBranch);
    if (targetCommit?.hash) {
      selectedCommitHash.value = targetCommit.hash;
    }

    // 拉取成功后，先置 loading=false 再排定时器，否则 0ms 定时器会被 closePullGitTreeDialog 的 loading 守卫拦截，导致弹窗无法关闭
    pullGitTreeDialogLoading.value = false;
    clearPullGitTreeDialogTimer();
    pullGitTreeDialogTimer.value = window.setTimeout(() => {
      pullGitTreeDialogTimer.value = null;
      closePullGitTreeDialog();
    }, gitTreeOperationDialogAutoCloseDelayMs);

    // 期间若已切换项目，跳过收尾刷新，避免旧项目的回包覆盖新项目。
    if (isGitTreeAborted(abortTick) || isPullAbortedByUser()) return;

    // 拉取成功后，先从远端重新 fetch，确保后续局部刷新能拿到最新的远端分支/提交状态
    const fetchResult = await bridge.agent
      .fetchGitTree(project.projectId)
      .catch(() => null);
    if (isPullAbortedByUser()) return;
    if (data.value && fetchResult?.summary) {
      data.value = { ...data.value, ...fetchResult.summary };
    }

    // 局部刷新：只更新当前分支、本地/远端分支与提交日志，避免用 loadGitTree 先把 commits 清空再异步回填，造成历史“闪空”问题
    const requestSeq = ++gitTreeRequestSeq.value;
    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, requestSeq),
      loadGitTreeLocalBranches(project.projectId, requestSeq),
      loadGitTreeRemoteBranches(project.projectId, requestSeq),
    ]);
    if (isPullAbortedByUser()) return;

    const branchName = data.value?.currentBranch || "";
    const refreshedCommit = branchName
      ? await loadCommitLogAroundBranch(
          project.projectId,
          branchName,
          requestSeq,
        )
      : null;
    if (
      refreshedCommit &&
      data.value &&
      isCurrentGitTreeRequest(requestSeq) &&
      !isPullAbortedByUser()
    ) {
      data.value = {
        ...data.value,
        selectedCommit: refreshedCommit,
      };
      selectedCommitHash.value = refreshedCommit.hash;
      selectedFilePath.value = "";
      selectedFilesShow.value = false;
      selectedFilePathShow.value = false;
      loadCommitDetail(refreshedCommit, "");
      jumpToSelectedVersion(refreshedCommit.hash);
      flashCommitLogRow(refreshedCommit.hash);
    }
  } catch (e) {
    clearPullGitTreeDialogTimer();
    // 用户主动结束拉取任务：不展示错误（AbortError 只是取消的载体）。
    if (isPullAbortedByUser() || isGitTreeAbortError(e)) return;
    pullGitTreeDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    // 仅在本次代号仍然有效时复位 loading，避免把用户新开的一次拉取拖回非 loading 态。
    if (!isPullAbortedByUser()) pullGitTreeDialogLoading.value = false;
  }
}

async function confirmPushGitTree() {
  const project = activeProject.value;
  if (!project || pushGitTreeDialogLoading.value) return;
  const selectedCommitHashBeforePush = selectedCommitHash.value;
  const branches = pushGitTreeDialog.value.branches
    .filter((branch) => pushGitTreeDialog.value.selectedBranches[branch])
    .map((localBranch) => ({
      localBranch,
      remoteBranch: getRemoteBranchForLocal(localBranch),
    }));
  if (!branches.length) {
    pushGitTreeDialog.value.message = gt("messages.selectBranchToPush");
    return;
  }

  pushGitTreeDialogLoading.value = true;
  pushGitTreeDialog.value.message = gt("messages.pushing");
  const abortTick = beginGitTreeAbortScope();
  try {
    const result = await bridge.agent.pushGitTree(project.projectId, {
      remote: pushGitTreeDialog.value.remote,
      branches,
    });
    data.value = {
      ...data.value!,
      ...result.summary,
    };
    pushGitTreeDialog.value.message =
      result.message || gt("messages.pushSuccess");

    // push成功之后，就马上关闭弹窗
    pushGitTreeDialogLoading.value = false;
    clearPushGitTreeDialogTimer();
    pushGitTreeDialogTimer.value = window.setTimeout(() => {
      pushGitTreeDialogTimer.value = null;
      closePushGitTreeDialog();
    }, gitTreeOperationDialogAutoCloseDelayMs);

    // 期间若已切换项目，跳过收尾刷新，避免旧项目的回包覆盖新项目。
    if (isGitTreeAborted(abortTick)) return;

    // push 成功后，先从远端重新 fetch，确保后续局部刷新能拿到最新的远端分支/提交状态
    const fetchResult = await bridge.agent
      .fetchGitTree(project.projectId)
      .catch(() => null);
    if (data.value && fetchResult?.summary) {
      data.value = { ...data.value, ...fetchResult.summary };
    }

    const requestSeq = ++gitTreeRequestSeq.value;
    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, requestSeq),
      loadGitTreeLocalBranches(project.projectId, requestSeq),
      loadGitTreeRemoteBranches(project.projectId, requestSeq),
    ]);

    const targetCommit = selectedCommitHashBeforePush
      ? await loadCommitLogAroundBranch(
          project.projectId,
          selectedCommitHashBeforePush,
          requestSeq,
        )
      : null;
    if (targetCommit && data.value && isCurrentGitTreeRequest(requestSeq)) {
      data.value = {
        ...data.value,
        selectedCommit: targetCommit,
      };
      selectedCommitHash.value = targetCommit.hash;
      selectedFilePath.value = "";
      selectedFilesShow.value = false;
      selectedFilePathShow.value = false;
      loadCommitDetail(targetCommit, "");
      jumpToSelectedVersion(targetCommit.hash);
      flashCommitLogRow(targetCommit.hash);
    }

    emit("git-tree-projects-changed");
  } catch (e) {
    clearPushGitTreeDialogTimer();
    pushGitTreeDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    pushGitTreeDialogLoading.value = false;
  }
}

async function confirmMergeGitTree() {
  const project = activeProject.value;
  if (!project || mergeGitTreeDialogLoading.value) return;
  const isVersionMerge = mergeGitTreeDialog.value.activeTab === "version";
  const sourceBranch = mergeGitTreeDialog.value.sourceBranch.trim();
  const sourceCommit = mergeGitTreeDialog.value.sourceCommit.trim();
  const sourceRef = isVersionMerge ? sourceCommit : sourceBranch;
  if (!sourceRef) {
    mergeGitTreeDialog.value.message = isVersionMerge
      ? gt("messages.selectVersionToMerge")
      : gt("messages.selectBranchToMerge");
    return;
  }

  mergeGitTreeDialogLoading.value = true;
  mergeGitTreeDialog.value.message = gt("messages.merging");
  mergeGitTreeDialog.value.errorHint = "";
  const abortTick = beginGitTreeAbortScope();
  try {
    const result = await bridge.agent.mergeGitTree(project.projectId, {
      sourceRef,
    });
    data.value = {
      ...data.value!,
      ...result.summary,
    };
    mergeGitTreeDialog.value.message =
      result.message || gt("messages.mergeSuccess");

    // 合并成功后，先置 loading=false 再排定时器，否则 0ms 定时器会被 closeMergeGitTreeDialog 的 loading 守卫拦截，导致弹窗无法关闭
    mergeGitTreeDialogLoading.value = false;
    clearMergeGitTreeDialogTimer();
    mergeGitTreeDialogTimer.value = window.setTimeout(() => {
      mergeGitTreeDialogTimer.value = null;
      closeMergeGitTreeDialog();
    }, gitTreeOperationDialogAutoCloseDelayMs);

    // 期间若已切换项目，跳过收尾刷新，避免旧项目的回包覆盖新项目。
    if (isGitTreeAborted(abortTick)) return;

    // 合并成功后，先从远端重新 fetch，确保后续局部刷新能拿到最新的远端分支/提交状态（尤其合并自远端分支时）
    const fetchResult = await bridge.agent
      .fetchGitTree(project.projectId)
      .catch(() => null);
    if (data.value && fetchResult?.summary) {
      data.value = { ...data.value, ...fetchResult.summary };
    }

    // 局部刷新：只更新当前分支、本地/远端分支与提交日志，避免用 loadGitTree 先把 commits 清空再异步回填，造成历史“闪空”问题
    const requestSeq = ++gitTreeRequestSeq.value;
    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, requestSeq),
      loadGitTreeLocalBranches(project.projectId, requestSeq),
      loadGitTreeRemoteBranches(project.projectId, requestSeq),
    ]);

    const branchName = data.value?.currentBranch || "";
    const refreshedCommit = branchName
      ? await loadCommitLogAroundBranch(
          project.projectId,
          branchName,
          requestSeq,
        )
      : null;
    if (refreshedCommit && data.value && isCurrentGitTreeRequest(requestSeq)) {
      data.value = {
        ...data.value,
        selectedCommit: refreshedCommit,
      };
      selectedCommitHash.value = refreshedCommit.hash;
      selectedFilePath.value = "";
      selectedFilesShow.value = false;
      selectedFilePathShow.value = false;
      loadCommitDetail(refreshedCommit, "");
      jumpToSelectedVersion(refreshedCommit.hash);
      flashCommitLogRow(refreshedCommit.hash);
    }
  } catch (e) {
    clearMergeGitTreeDialogTimer();
    const message = e instanceof Error ? e.message : String(e);
    mergeGitTreeDialog.value.message = message;
    mergeGitTreeDialog.value.errorHint = mergeGitErrorHint(message);
  } finally {
    mergeGitTreeDialogLoading.value = false;
  }
}

function commitDetailCacheKey(hash: string, filePath = "") {
  return `${hash}\n${filePath}`;
}

function beginCommitDetailLoading() {
  commitDetailLoadingCount.value += 1;
  detailLoading.value = true;
}

function endCommitDetailLoading() {
  commitDetailLoadingCount.value = Math.max(
    0,
    commitDetailLoadingCount.value - 1,
  );
  if (commitDetailLoadingCount.value === 0) {
    detailLoading.value = false;
  }
}

function isCurrentCommitDetailRequest(requestSeq: number) {
  return requestSeq === commitDetailRequestSeq.value;
}

function isCurrentGitTreeRequest(requestSeq: number) {
  return requestSeq === gitTreeRequestSeq.value;
}

/**
 * 中止当前这一代 git-tree 请求。
 * - 渲染层：把在途的 bridge 调用统一标记为已中止，并让 requestSeq / abortTick 失效，避免旧数据回填。
 * - 主进程：通知 nodegit worker 放弃仍在执行的 git 读取，尽快释放 IO。
 * 返回新的 AbortController，供下一批请求继续使用。
 */
function abortPendingGitTreeRequests() {
  const controller = gitTreeAbortController;
  gitTreeAbortController = new AbortController();

  // 先让中止代号自增：所有发起时记录了代号、但尚未回包的流程（stash / 工作区状态 /
  // 搜索 / 详情弹窗 / 写入类收尾刷新等）会立刻被判定为「已中止」，不再回填旧项目数据。
  // 放在最前面，是为了让后续每一项状态复位的「旧回包」都一定拿到已失效的代号。
  gitTreeAbortTick.value += 1;

  // 让所有 based on requestSeq 的旧回调立即失效
  gitTreeRequestSeq.value += 1;
  commitDetailRequestSeq.value += 1;
  // 详情 / 下拉刷新 / fetch / 写入类弹窗的 loading 一并复位：旧请求即使被中止，
  // 也不会把新项目重新拖回 loading 态。
  commitDetailLoadingCount.value = 0;
  detailLoading.value = false;
  loading.value = false;
  fetchingProject.value = false;
  branchSwitching.value = false;
  branchSwitchingName.value = "";
  branchManageDialogLoading.value = false;
  branchDeleteConfirmLoading.value = false;
  branchRenameLoading.value = false;
  remoteBranchCheckoutLoading.value = false;
  pullGitTreeDialogLoading.value = false;
  pushGitTreeDialogLoading.value = false;
  mergeGitTreeDialogLoading.value = false;
  stashOperationLoading.value = false;
  workspaceCommitLoading.value = false;
  workspaceCommitGenerating.value = false;
  workspaceFileActionLoading.value = false;
  workspaceHunkActionLoading.value = "";
  workspaceDiscardAllLoading.value = false;
  // 分页 / 内容加载 / 分支切换 / 搜索 / 详情弹窗等读取状态全部复位，
  // 避免旧项目的请求把界面重新拉回 loading。
  commitLogLoadingMore.value = false;
  commitLogLoadingContent.value = false;
  commitLogLoadingDirection.value = "";
  commitLogBranchLoading.value = false;
  commitLogBranchLoadSeq.value += 1;
  localBranchUpstreamSeq.value += 1;
  stashLoading.value = false;
  workspaceStatusLoading.value = false;
  workspacePatchLoading.value = false;
  mergeVersionCommitListLoading.value = false;
  mergeVersionHashSearchLoading.value = false;
  searchDetailLoading.value = false;
  gitTreeSearchLoading.value = false;
  gitTreeSearchSeq.value += 1;
  workspaceStatusRefreshPending = false;
  clearWorkspaceStatusAutoRefreshTimer();
  clearRemoteGitTreeFetchTimer();
  clearFetchGitTreeDialogTimer();
  if (fetchGitTreeDialog.value.visible) {
    fetchGitTreeDialog.value.visible = false;
    fetchGitTreeDialog.value.status = "loading";
  }
  if (!controller.signal.aborted) controller.abort();

  // 通知主进程放弃当前仓库仍在执行的读取（带上项目 id 以便主进程定位仓库）。
  // fire-and-forget：渲染层不等待它，新项目的加载可以立刻开始。
  void bridge.agent
    .abortGitTreeRequests(activeProjectId.value || undefined)
    .catch(() => {});
  return gitTreeAbortController;
}

/** 判断错误是否为本次主动中止（中止时不应展示错误、也不应继续回填数据）。 */
function isGitTreeAbortError(e: unknown) {
  if (!e) return false;
  if (e instanceof DOMException && e.name === "AbortError") return true;
  const name = (e as { name?: string })?.name;
  if (name === "AbortError") return true;
  const message =
    e instanceof Error
      ? e.message
      : typeof e === "string"
        ? e
        : String((e as { message?: string })?.message ?? "");
  // Electron IPC 会把主进程错误包装成
  // 「Error invoking remote method '...': Error: agent.errors.aborted」，
  // 这里用包含判断，避免包装后漏判导致旧项目的错误被展示到新项目上。
  return message.includes("agent.errors.aborted");
}

/**
 * 判断某个「无 requestSeq」的异步流程是否已被项目切换中止。
 * tick 为流程发起时记录的 gitTreeAbortTick 值，与当前值不一致即表示已中止。
 * 已中止时应直接 return，既不回填旧项目数据，也不把中止错误显示到界面上。
 */
function isGitTreeAborted(tick: number) {
  return tick !== gitTreeAbortTick.value;
}

function beginGitTreeAbortScope() {
  return gitTreeAbortTick.value;
}

/** 统一的错误处理：主动中止（切换项目）时静默忽略，其余错误照常回调。 */
function handleGitTreeError(e: unknown, onError: (message: string) => void) {
  if (isGitTreeAbortError(e)) return;
  onError(e instanceof Error ? e.message : String(e));
}

function showBranchSwitchError(message: string, command = "") {
  branchSwitchDialog.value = {
    visible: true,
    title: gt("dialogs.branchSwitchFailed"),
    command,
    message,
  };
}

function closeBranchSwitchError() {
  branchSwitchDialog.value.visible = false;
}

function closeBranchSwitching() {
  branchSwitching.value = false;
  branchSwitchingName.value = "";
}

function openBranchSectionContextMenu(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  branchContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    branch: "",
    type: "section",
  };
}

function openBranchContextMenu(
  branch: string,
  event: MouseEvent,
  remote = false,
) {
  event.preventDefault();
  event.stopPropagation();
  branchContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    branch,
    type: remote ? "remote" : "local",
  };
}

function closeBranchContextMenu() {
  branchContextMenu.value.visible = false;
}

function openGitTreeSearchCommitContextMenu(
  result: GitTreeSearchResult,
  event: MouseEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  if (!result.hash) return;
  selectedSearchCommitHash.value = result.hash;
  closeBranchContextMenu();
  closeWorkspaceFileContextMenu();
  closeStashContextMenu();
  closeFileOpenMenu();
  gitTreeSearchCommitContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    hash: result.hash,
  };
}

function closeGitTreeSearchCommitContextMenu() {
  gitTreeSearchCommitContextMenu.value.visible = false;
}

function openGitLogCommitContextMenu(commit: GitTreeCommit, event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (!commit.hash || commit.isGraphLine) return;
  closeBranchContextMenu();
  closeWorkspaceFileContextMenu();
  closeStashContextMenu();
  closeFileOpenMenu();
  closeGitTreeSearchCommitContextMenu();
  gitLogCommitContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    hash: commit.hash,
    shortHash: commit.shortHash,
    subject: commit.subject,
  };
}

function closeGitLogCommitContextMenu() {
  gitLogCommitContextMenu.value.visible = false;
}

function closeCommitAnalysisDialog() {
  if (commitAnalysisDialog.value.loading) return;
  commitAnalysisDialog.value.visible = false;
  commitAnalysisDialog.value.message = "";
  commitAnalysisDialog.value.commit = null;
}

async function openCommitAnalysisDialog() {
  const project = activeProject.value;
  const hash = gitLogCommitContextMenu.value.hash;
  closeGitLogCommitContextMenu();
  if (!project || !hash) return;
  const abortTick = beginGitTreeAbortScope();
  commitAnalysisDialog.value = {
    visible: true,
    loading: true,
    message: "",
    commit: null,
    isMerge: false,
    localBranches: [],
    remoteBranches: [],
    parents: [],
    mergeBaseHash: "",
    mergeBaseShortHash: "",
    mergeBaseSubject: "",
    mergeBaseBranches: [],
    parentInfo: [],
  };
  try {
    const analysis = await bridge.agent.getGitTreeCommitAnalysis(
      project.projectId,
      hash,
    );
    // 切换项目时该读取会被中止：直接丢弃结果，避免旧项目数据回填到新项目。
    if (isGitTreeAborted(abortTick)) return;
    if (!analysis || !commitAnalysisDialog.value.visible) {
      commitAnalysisDialog.value.loading = false;
      if (!analysis) commitAnalysisDialog.value.message = "无法分析该版本";
      return;
    }
    commitAnalysisDialog.value = {
      visible: true,
      loading: false,
      message: "",
      commit: analysis.commit,
      isMerge: analysis.isMerge,
      localBranches: analysis.localBranches ?? [],
      remoteBranches: analysis.remoteBranches ?? [],
      parents: analysis.parents ?? [],
      mergeBaseHash: analysis.mergeBaseHash ?? "",
      mergeBaseShortHash: analysis.mergeBaseShortHash ?? "",
      mergeBaseSubject: analysis.mergeBaseSubject ?? "",
      mergeBaseBranches: analysis.mergeBaseBranches ?? [],
      parentInfo: analysis.parentInfo ?? [],
    };
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    commitAnalysisDialog.value.loading = false;
    handleGitTreeError(e, (message) => {
      commitAnalysisDialog.value.message = message;
    });
  }
}

const commitAnalysisNarrative = computed(() => {
  const dialog = commitAnalysisDialog.value;
  if (!dialog.isMerge || !dialog.parentInfo.length) return "";
  const [first, second] = dialog.parentInfo;
  const firstBranch = first?.branch || "某个分支";
  const secondBranch = second?.branch || "另一个分支";
  const firstAhead = first?.commitsAhead ?? 0;
  const secondAhead = second?.commitsAhead ?? 0;
  const base = dialog.mergeBaseShortHash || "相同祖先";
  return `当前版本是 ${firstBranch} 后续提交了 ${firstAhead} 个版本后，又合并了 ${secondBranch} 的 ${secondAhead} 个版本，两分支在此之前的共同历史基点为 ${base}。`;
});

async function showCommitInFullHistory(hash: string) {
  const project = activeProject.value;
  if (!project || !hash) return;

  // 若目标 commit 已存在于当前已加载的历史中，直接平滑滚动，避免重新加载造成闪动。
  if (data.value && commitRowIndexByHash(hash) >= 0) {
    const commit = realGitTreeCommits(data.value.commits).find(
      (item) => item.hash === hash,
    );
    selectedCommitHash.value = hash;
    selectedFilePath.value = "";
    selectedFilesShow.value = false;
    selectedFilePathShow.value = false;
    if (commit) {
      data.value = { ...data.value, selectedCommit: commit };
      await loadCommitDetail(commit, "");
    }
    await jumpToSelectedVersion(hash);
    flashCommitLogRow(hash);
    return;
  }

  const requestSeq = ++gitTreeRequestSeq.value;
  activeWorkspaceTab.value = "history";
  selectedLogBranch.value = "";
  selectedCommitHash.value = "";
  selectedFilePath.value = "";
  selectedFilesShow.value = false;
  selectedFilePathShow.value = false;
  commitLogLoadingContent.value = true;
  error.value = "";

  if (data.value) {
    data.value = {
      ...data.value,
      commits: [],
      selectedCommit: null,
      selectedCommitFiles: [],
      selectedFilePatch: "",
    };
  }

  try {
    const targetCommit = await loadCommitLogAroundBranch(
      project.projectId,
      hash,
      requestSeq,
    );
    if (!targetCommit || !data.value || !isCurrentGitTreeRequest(requestSeq)) {
      return;
    }
    data.value = {
      ...data.value,
      selectedCommit: targetCommit,
    };
    selectedCommitHash.value = targetCommit.hash;
    selectedFilePath.value = "";

    // 先禁止滚动，切换完数据，200ms之后恢复
    tableLoadingAllow.value = false;

    await loadCommitDetail(targetCommit, "");
    await jumpToSelectedVersion(targetCommit.hash);
    flashCommitLogRow(targetCommit.hash);

    setTimeout(() => {
      tableLoadingAllow.value = true;
    }, 200);
  } catch (e) {
    if (isCurrentGitTreeRequest(requestSeq)) {
      error.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    if (isCurrentGitTreeRequest(requestSeq)) {
      commitLogLoadingContent.value = false;
    }
  }
}

async function showSearchCommitInFullHistory() {
  const hash = gitTreeSearchCommitContextMenu.value.hash;
  if (!hash) return;
  closeGitTreeSearchCommitContextMenu();
  await showCommitInFullHistory(hash);
}

function jumpToMergeBaseCommit() {
  const hash = commitAnalysisDialog.value.mergeBaseHash;
  if (!hash) return;
  closeCommitAnalysisDialog();
  void scrollToLoadedCommitOrReload(hash);
}

async function scrollToLoadedCommitOrReload(hash: string) {
  const project = activeProject.value;
  if (!project || !hash) return;

  // 若该 commit 已存在于当前已加载的历史中（DOM 已渲染），直接平滑滚动过去，
  // 避免重新加载数据造成“清空再回填”的闪动。
  if (data.value && commitRowIndexByHash(hash) >= 0) {
    const commit = realGitTreeCommits(data.value.commits).find(
      (item) => item.hash === hash,
    );
    selectedCommitHash.value = hash;
    selectedFilePath.value = "";
    selectedFilesShow.value = false;
    selectedFilePathShow.value = false;
    if (commit) {
      data.value = { ...data.value, selectedCommit: commit };
      await loadCommitDetail(commit, "");
    }
    await jumpToSelectedVersion(hash);
    flashCommitLogRow(hash);
    return;
  }

  // 未在已加载历史中，退回完整历史跳转（重新加载该 commit 前后各 50 条并居中）。
  await showCommitInFullHistory(hash);
}

function openBranchScopeMenu() {
  branchScopeMenuOpen.value = !branchScopeMenuOpen.value;
  if (branchScopeMenuOpen.value) {
    branchScopeSearch.value = "";
    void nextTick(() => {
      branchScopeSearchInputRef.value?.focus();
    });
  }
}

function closeBranchScopeMenu() {
  branchScopeMenuOpen.value = false;
  branchScopeSearch.value = "";
}

function handleBranchScopeGlobalClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    branchScopeButtonRef.value?.contains(target) ||
    branchScopeMenuRef.value?.contains(target) ||
    pullRemoteSelectRef.value?.contains(target) ||
    pullRemoteBranchSelectRef.value?.contains(target) ||
    mergeGitTreeDialogSelectRef.value?.contains(target) ||
    mergeVersionBranchSelectRef.value?.contains(target) ||
    trackRemoteBranchPanelRef.value?.contains(target)
  ) {
    return;
  }
  closeBranchScopeMenu();
  pullRemoteMenuOpen.value = false;
  closePullRemoteBranchMenu();
  closeMergeGitTreeDialogMenu();
  closeMergeVersionBranchMenu();
  closeTrackRemoteBranchDialog();
  closeGitTreeSearchCommitContextMenu();
  closeGitLogCommitContextMenu();
  closeProjectContextMenu();
  closeCommitRangePicker();
  commitFilterDatePickerOpen.value = false;
}

function handleWorkspaceBulkActionGlobalClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    workspaceBulkActionButtonRef.value?.contains(target) ||
    workspaceBulkActionMenuRef.value?.contains(target) ||
    workspaceStagingViewButtonRef.value?.contains(target) ||
    workspaceStagingViewMenuRef.value?.contains(target) ||
    workspaceCommitAiMenuButtonRef.value?.contains(target) ||
    workspaceCommitAiMenuRef.value?.contains(target)
  ) {
    return;
  }
  closeWorkspaceBulkActionMenu();
  closeWorkspaceStagingViewMenu();
  closeWorkspaceCommitAiMenu();
  closeFileOpenMenu();
  closeDiffContextMenu();
}

function closeFileOpenMenu() {
  fileOpenMenu.value.visible = false;
}

function closeDiffContextMenu() {
  diffContextMenu.value.visible = false;
}

function customDiffLineNumber(line: {
  oldLineNumber?: string;
  newLineNumber?: string;
  actionLineNumber?: string;
  type?: string;
}) {
  const actionLine = Number.parseInt(
    "actionLineNumber" in line ? String(line.actionLineNumber || "") : "",
    10,
  );
  const newLine = Number.parseInt(line.newLineNumber || "", 10);
  const oldLine = Number.parseInt(line.oldLineNumber || "", 10);
  return Math.max(
    1,
    Number.isFinite(actionLine)
      ? actionLine
      : Number.isFinite(newLine)
        ? newLine
        : Number.isFinite(oldLine)
          ? oldLine
          : 1,
  );
}

function openDiffContextMenuAtLine(
  filePath: string,
  line: {
    oldLineNumber?: string;
    newLineNumber?: string;
    actionLineNumber?: string;
    type?: string;
  },
  event: MouseEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  const menuWidth = 280;
  const menuHeight = 72;
  const edgePadding = 10;
  const left = Math.min(
    Math.max(edgePadding, event.clientX),
    Math.max(edgePadding, window.innerWidth - menuWidth - edgePadding),
  );
  const top = Math.min(
    Math.max(edgePadding, event.clientY),
    Math.max(edgePadding, window.innerHeight - menuHeight - edgePadding),
  );
  diffContextMenu.value = {
    visible: true,
    x: left,
    y: top,
    filePath,
    line: customDiffLineNumber(line),
  };
  closeFileOpenMenu();
  closeWorkspaceFileContextMenu();
}

async function openDiffFileWithEditor(app: "vscode" | "cursor") {
  const filePath = diffContextMenu.value.filePath;
  if (!filePath) return;
  const project = activeProject.value;
  if (!project) return;
  const line = diffContextMenu.value.line;
  closeDiffContextMenu();
  await bridge.app
    .openFileAtLine({
      rootPath: project.rootPath,
      filePath,
      line,
      app,
    })
    .catch(() => {});
}

function openFileOpenMenu(filePath: string, event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  closeWorkspaceFileContextMenu();
  fileOpenMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    filePath,
  };
}

async function openGitTreeFileWithApp(app: FileOpenApp) {
  const project = activeProject.value;
  const filePath = fileOpenMenu.value.filePath;
  if (!project || !filePath) return;
  closeFileOpenMenu();
  try {
    if (isFileEditorApp(app)) {
      await bridge.app.openFilePath({
        rootPath: project.rootPath,
        filePath,
        app: app.id,
      });
      return;
    }
    if (app.type === "reveal") {
      await bridge.app.revealFileInFinder({
        rootPath: project.rootPath,
        filePath,
      });
      return;
    }
    await bridge.app.openProjectPath({
      path: project.rootPath,
      app: app.id,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (activeWorkspaceTab.value === "status") {
      workspaceCommitMessageText.value = message;
    } else {
      error.value = message;
    }
  }
}

function selectBranchScope(branchName: string) {
  const isAllBranches = !branchName;
  selectedLogBranch.value = branchName;
  branchScopeMenuOpen.value = false;

  if (!data.value) return;
  const scopeBranch = isAllBranches ? data.value.currentBranch : branchName;
  const targetCommit = scopeBranch
    ? defaultCommitForBranch(data.value, scopeBranch)
    : (data.value.selectedCommit ?? null);
  if (!targetCommit) return;

  selectedCommitHash.value = targetCommit.hash;
  selectedFilePath.value = "";
  selectedFilesShow.value = false;
  selectedFilePathShow.value = false;
  void loadCommitDetail(targetCommit, "");
}

function handleCreateBranchFromContextMenu() {
  closeBranchContextMenu();
  openBranchManageDialog("create");
}

function handleDeleteBranchesFromContextMenu() {
  closeBranchContextMenu();
  openBranchManageDialog("delete");
}

function openBranchRenameDialog(branch: string) {
  closeBranchContextMenu();
  branchRenameDialog.value = {
    visible: true,
    oldBranch: branch,
    newBranch: branch,
    message: "",
  };
}

function closeBranchRenameDialog() {
  if (branchRenameLoading.value) return;
  branchRenameDialog.value.visible = false;
}

async function confirmBranchRename() {
  const project = activeProject.value;
  const oldBranch = branchRenameDialog.value.oldBranch.trim();
  const newBranch = branchRenameDialog.value.newBranch.trim();
  if (!project || branchRenameLoading.value || !oldBranch) return;
  if (!newBranch) {
    branchRenameDialog.value.message = gt("messages.enterNewBranchName");
    return;
  }
  if (!isValidBranchName(newBranch)) {
    branchRenameDialog.value.message = gt("messages.invalidBranchName");
    return;
  }
  if (oldBranch === newBranch) {
    branchRenameDialog.value.message = gt("messages.branchNameUnchanged");
    return;
  }
  if (localBranchItems.value.includes(newBranch)) {
    branchRenameDialog.value.message = gt("messages.branchExists");
    return;
  }

  branchRenameLoading.value = true;
  branchRenameDialog.value.message = gt("messages.renamingBranch");
  try {
    const abortTick = beginGitTreeAbortScope();
    await bridge.agent.renameGitBranch(project.projectId, oldBranch, newBranch);
    branchRenameDialog.value.message = gt("messages.renameSuccess");
    if (selectedBranchName.value === oldBranch)
      selectedBranchName.value = newBranch;
    // 期间若已切换项目，跳过收尾刷新，避免旧项目请求覆盖新项目。
    if (isGitTreeAborted(abortTick)) return;
    await loadGitTree("", "", { detailOnly: true, preserveNavScroll: true });
    clearBranchManageDialogTimer();
    branchManageDialogTimer.value = window.setTimeout(() => {
      branchManageDialogTimer.value = null;
      closeBranchRenameDialog();
    }, 1600);
  } catch (e) {
    branchRenameDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    branchRenameLoading.value = false;
  }
}

function handleCopyBranchNameFromContextMenu() {
  const branch = branchContextMenu.value.branch;
  if (!branch) return;
  closeBranchContextMenu();
  void bridge.app.copyText(branch).catch(() => {});
}

function handleCopyShortHashFromContextMenu() {
  const shortHash = gitLogCommitContextMenu.value.shortHash;
  if (!shortHash) return;
  closeGitLogCommitContextMenu();
  void bridge.app.copyText(shortHash).catch(() => {});
}

// 判断事件目标是否为可编辑元素（input/textarea/select/contenteditable），
// 避免在这些输入框内按 Cmd/Ctrl+C 时拦截系统自带的复制行为。
function isEditableTarget(target: EventTarget | null) {
  const element = target as HTMLElement | null;
  if (!element || !(element instanceof HTMLElement)) return false;
  return Boolean(
    element.closest(
      "input, textarea, select, [contenteditable='true'], [contenteditable='']",
    ),
  );
}

// 在 Git-tree 面板内，选中某个 commit 后按 Cmd/Ctrl + C，复制当前选中 commit 的短 hash。
function handleCopySelectedCommitShortcut(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey)) return;
  if (event.key.toLowerCase() !== "c") return;
  // 焦点在可编辑元素内时，交给浏览器默认复制行为
  if (isEditableTarget(event.target)) return;
  // 焦点必须在 Git-tree 面板内，避免影响其他区域的复制
  if (!gitTreeShellRef.value?.contains(document.activeElement as Node)) return;
  const hash = selectedCommitHash.value;
  if (!hash) return;
  const commit = realGitTreeCommits(data.value?.commits ?? []).find(
    (item) => item.hash === hash,
  );
  const shortHash = commit?.shortHash || hash.slice(0, 7);
  if (!shortHash) return;
  event.preventDefault();
  void bridge.app
    .copyText(shortHash)
    .then(() => {
      toast.show(`已复制短 hash ${shortHash}`, "success", 2000);
    })
    .catch(() => {});
}

function handleMarkCommitFromContextMenu() {
  const hash = gitLogCommitContextMenu.value.hash;
  if (!hash) return;
  closeGitLogCommitContextMenu();
  void openCommitMarkCreateDialog(hash);
}

function clearTrackRemoteBranchDialogTimer() {
  if (trackRemoteBranchDialogTimer.value !== null) {
    window.clearTimeout(trackRemoteBranchDialogTimer.value);
    trackRemoteBranchDialogTimer.value = null;
  }
}

function closeTrackRemoteBranchDialog() {
  if (trackRemoteBranchDialogLoading.value) return;
  clearTrackRemoteBranchDialogTimer();
  trackRemoteBranchDialog.value.visible = false;
  trackRemoteBranchDialog.value.message = "";
  trackRemoteBranchSearch.value = "";
}

async function scrollTrackRemoteBranchIntoView() {
  const currentUpstream = trackRemoteBranchDialog.value.currentUpstream.trim();
  if (!trackRemoteBranchDialog.value.visible || !currentUpstream) return;

  await nextTick();
  await sleep();

  if (!trackRemoteBranchDialog.value.visible) return;
  const container = trackRemoteBranchListRef.value;
  if (!container) return;
  const target = Array.from(
    container.querySelectorAll<HTMLElement>("[data-track-remote-branch]"),
  ).find((element) =>
    isCurrentTrackRemoteBranch(element.dataset.trackRemoteBranch || ""),
  );
  if (!target) return;

  target.scrollIntoView({
    behavior: "auto",
    block: "center",
    inline: "nearest",
  });
}

async function openTrackRemoteBranchDialog(branch: string) {
  const menuX = branchContextMenu.value.x;
  const menuY = branchContextMenu.value.y;
  const panelWidth = 420;
  const panelHeight = 520;
  const gap = 8;
  const nextX = Math.min(
    Math.max(12, menuX + 168 + gap),
    Math.max(12, window.innerWidth - panelWidth - 12),
  );
  const nextY = Math.min(
    Math.max(12, menuY),
    Math.max(12, window.innerHeight - panelHeight - 12),
  );

  closeBranchContextMenu();
  clearTrackRemoteBranchDialogTimer();
  trackRemoteBranchDialog.value = {
    visible: true,
    x: nextX,
    y: nextY,
    branch,
    currentUpstream: "",
    remote: "origin",
    message: gt("messages.loadingTrackRemoteBranch"),
  };
  trackRemoteBranchSearch.value = "";
  trackRemoteBranchDialogLoading.value = true;
  void nextTick(() => trackRemoteBranchSearchInputRef.value?.focus());

  const project = activeProject.value;
  if (!project) {
    trackRemoteBranchDialog.value.message = gt("messages.projectNotReady");
    trackRemoteBranchDialogLoading.value = false;
    return;
  }

  const abortTick = beginGitTreeAbortScope();
  try {
    const result = await bridge.agent.getGitTreeBranchUpstream(
      project.projectId,
      branch,
    );
    // 切换项目时该读取会被中止：丢弃结果，避免旧项目数据回填。
    if (isGitTreeAborted(abortTick)) return;
    if (
      !trackRemoteBranchDialog.value.visible ||
      trackRemoteBranchDialog.value.branch !== branch
    ) {
      return;
    }
    trackRemoteBranchDialog.value.currentUpstream = result.upstream || "";
    trackRemoteBranchDialog.value.remote =
      result.upstream.split("/")[0] || "origin";
    trackRemoteBranchDialog.value.message = result.upstream
      ? gt("messages.trackRemoteBranchHint", {
          branch: displayGitBranchName(result.upstream),
        })
      : gt("messages.trackRemoteBranchNoUpstream");
    void scrollTrackRemoteBranchIntoView();
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      trackRemoteBranchDialog.value.message = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) trackRemoteBranchDialogLoading.value = false;
  }
}

async function selectTrackRemoteBranch(branch: string) {
  const project = activeProject.value;
  const localBranch = trackRemoteBranchDialog.value.branch.trim();
  if (!project || !localBranch || trackRemoteBranchDialogLoading.value) return;

  trackRemoteBranchDialogLoading.value = true;
  trackRemoteBranchDialog.value.message = gt("messages.trackingRemoteBranch");
  try {
    const result = await bridge.agent.setGitTreeBranchUpstream(
      project.projectId,
      {
        branch: localBranch,
        upstream: branch,
      },
    );
    trackRemoteBranchDialog.value.currentUpstream = result.upstream;
    trackRemoteBranchDialog.value.remote =
      result.upstream.split("/")[0] ||
      trackRemoteBranchDialog.value.remote ||
      "origin";
    localBranchUpstreams.value = {
      ...localBranchUpstreams.value,
      [localBranch]: result.upstream || "",
    };
    void loadGitTreeBranchUpstreams(project.projectId, gitTreeRequestSeq.value);
    trackRemoteBranchDialog.value.message =
      result.message ||
      gt("messages.trackRemoteBranchSuccess", {
        branch: displayGitBranchName(branch),
      });
    clearTrackRemoteBranchDialogTimer();
    trackRemoteBranchDialogTimer.value = window.setTimeout(() => {
      trackRemoteBranchDialogTimer.value = null;
      closeTrackRemoteBranchDialog();
    }, 1200);
  } catch (e) {
    trackRemoteBranchDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    trackRemoteBranchDialogLoading.value = false;
  }
}

function handleRenameBranchFromContextMenu() {
  const branch = branchContextMenu.value.branch;
  if (!branch) return;
  openBranchRenameDialog(branch);
}

function handleDeleteBranchFromContextMenu() {
  const branch = branchContextMenu.value.branch;
  if (!branch) return;
  closeBranchContextMenu();
  const item = deletableBranchItems.value.find(
    (entry) => entry.type === "local" && entry.name === branch,
  );
  if (item) openBranchDeleteConfirmDialog(item);
}

function handleDeleteRemoteBranchFromContextMenu() {
  const branch = branchContextMenu.value.branch;
  if (!branch) return;
  closeBranchContextMenu();
  const item = deletableBranchItems.value.find(
    (entry) => entry.type === "remote" && entry.name === branch,
  );
  if (item) openBranchDeleteConfirmDialog(item);
}

function clearFetchGitTreeDialogTimer() {
  if (fetchGitTreeDialogTimer.value !== null) {
    window.clearTimeout(fetchGitTreeDialogTimer.value);
    fetchGitTreeDialogTimer.value = null;
  }
}

function closeLoadingScreen() {
  loading.value = false;
}

function closeFetchGitTreeDialog() {
  fetchGitTreeDialogClosedByUser.value = true;
  fetchGitTreeDialog.value.visible = false;
  fetchGitTreeDialog.value.status = "loading";
  fetchGitTreeDialog.value.title = gt("dialogs.fetchLoadingTitle");
  fetchGitTreeDialog.value.message = gt("dialogs.fetchLoadingMessage");
}

function showFetchGitTreeLoading() {
  clearFetchGitTreeDialogTimer();
  fetchGitTreeDialogClosedByUser.value = false;
  fetchGitTreeDialog.value = {
    visible: true,
    status: "loading",
    title: gt("dialogs.fetchLoadingTitle"),
    message: gt("dialogs.fetchLoadingMessage"),
  };
}

function showFetchGitTreeSuccess(message = gt("dialogs.fetchSuccessMessage")) {
  if (fetchGitTreeDialogClosedByUser.value) return;
  clearFetchGitTreeDialogTimer();
  fetchGitTreeDialog.value = {
    visible: true,
    status: "success",
    title: gt("dialogs.fetchSuccessTitle"),
    message,
  };
  fetchGitTreeDialogTimer.value = window.setTimeout(() => {
    fetchGitTreeDialogTimer.value = null;
    closeFetchGitTreeDialog();
  }, 1200);
}

function showFetchGitTreeError(message: string) {
  if (fetchGitTreeDialogClosedByUser.value) return;
  clearFetchGitTreeDialogTimer();
  fetchGitTreeDialog.value = {
    visible: true,
    status: "error",
    title: gt("dialogs.fetchErrorTitle"),
    message,
  };
}

function updateSelectedCommitMeta(
  detail: { selectedCommit: GitTreeCommit | null },
  requestSeq: number,
) {
  if (!data.value || !isCurrentCommitDetailRequest(requestSeq)) return;
  data.value = {
    ...data.value,
    selectedCommit: detail.selectedCommit,
  };
  selectedCommitHash.value =
    detail.selectedCommit?.hash ?? selectedCommitHash.value;
}

function updateSelectedCommitFiles(
  detail: { selectedCommitFiles: GitTreeFileChange[] },
  requestSeq: number,
  preferredFilePath = "",
) {
  if (!data.value || !isCurrentCommitDetailRequest(requestSeq)) return;
  const nextFiles = detail.selectedCommitFiles ?? [];
  const currentFilePath = selectedFilePath.value;
  data.value = {
    ...data.value,
    selectedCommitFiles: nextFiles,
  };
  if (preferredFilePath) {
    selectedFilePath.value = preferredFilePath;
  } else if (
    !currentFilePath ||
    !nextFiles.some((item) => item.filePath === currentFilePath)
  ) {
    selectedFilePath.value = nextFiles[0]?.filePath ?? "";
  }
}

function updateSelectedCommitFilePath(
  detail: { selectedFilePath: string },
  requestSeq: number,
) {
  if (!data.value || !isCurrentCommitDetailRequest(requestSeq)) return;
  selectedFilePath.value = detail.selectedFilePath;
}

function updateSelectedCommitPatch(
  detail: { selectedFilePatch: string },
  requestSeq: number,
) {
  if (!data.value || !isCurrentCommitDetailRequest(requestSeq)) return;
  data.value = {
    ...data.value,
    selectedFilePatch: detail.selectedFilePatch,
  };
}

function realGitTreeCommits(commits: GitTreeCommit[]) {
  return commits.filter((commit) => !commit.isGraphLine);
}

function cacheSelectedDetail(next: GitTreeData, filePath = "") {
  if (!next.selectedCommit?.hash) return;
  const detail: GitTreeCommitDetail = {
    selectedCommit: next.selectedCommit,
    selectedCommitFiles: next.selectedCommitFiles ?? [],
    selectedFilePatch: next.selectedFilePatch ?? "",
    selectedFilePath:
      filePath &&
      next.selectedCommitFiles?.some((item) => item.filePath === filePath)
        ? filePath
        : (next.selectedCommitFiles?.[0]?.filePath ?? ""),
  };
  commitDetailCache.value = {
    ...commitDetailCache.value,
    [commitDetailCacheKey(next.selectedCommit.hash, detail.selectedFilePath)]:
      detail,
    [commitDetailCacheKey(next.selectedCommit.hash, "")]: detail,
  };
}

function defaultCommitHashForBranch(
  next: GitTreeData,
  preferredBranch = selectedBranchName.value,
) {
  const branchName = preferredBranch || next.currentBranch;
  const commits = realGitTreeCommits(next.commits);
  if (branchName) {
    const branchCommit = commits.find((commit) =>
      commitBelongsToBranch(commit, branchName),
    );
    if (branchCommit) return branchCommit.hash;
  }
  return next.selectedCommit?.hash ?? commits[0]?.hash ?? "";
}

function defaultCommitForBranch(
  next: GitTreeData,
  preferredBranch = selectedBranchName.value,
) {
  const branchName = preferredBranch || next.currentBranch;
  const commits = realGitTreeCommits(next.commits);
  if (branchName) {
    const branchCommit = commits.find((commit) =>
      commitBelongsToBranch(commit, branchName),
    );
    if (branchCommit) return branchCommit;
  }
  return next.selectedCommit ?? commits[0] ?? "";
}

function normalizeRefs(refs: string[]) {
  return refs && refs?.length
    ? refs.map((ref) => ref.replace(/^HEAD ->\s*/, "")).filter(Boolean)
    : [];
}

function shortAuthor(author: string) {
  return author.length > 34 ? `${author.slice(0, 32)}…` : author;
}

function fileChangeSign(file: GitTreeFileChange) {
  const total = file.additions + file.deletions;
  return total > 0 ? total : "•";
}

function fileChangeType(file: GitTreeFileChange) {
  const status = (file.status || "").trim().toUpperCase();
  if (status === "??") return "unknown";
  if (status.includes("U")) return "conflict";
  if (status.includes("R")) return "renamed";
  if (status.includes("C")) return "copied";
  if (status.includes("A")) return "added";
  if (status.includes("D")) return "deleted";
  return "modified";
}

function fileChangeIcon(file: GitTreeFileChange) {
  const type = fileChangeType(file);
  if (type === "added") return "+";
  if (type === "deleted") return "−";
  if (type === "renamed") return "↔";
  if (type === "copied") return "⧉";
  if (type === "conflict") return "!";
  if (type === "unknown") return "?";
  return "•••";
}

function fileChangeLabel(file: GitTreeFileChange) {
  const type = fileChangeType(file);
  if (type === "added") return gt("files.changeTypes.added");
  if (type === "deleted") return gt("files.changeTypes.deleted");
  if (type === "renamed") return gt("files.changeTypes.renamed");
  if (type === "copied") return gt("files.changeTypes.copied");
  if (type === "conflict") return gt("files.changeTypes.conflict");
  if (type === "unknown") return gt("files.changeTypes.unknown");
  return gt("files.changeTypes.modified");
}

function diffLineType(line: string) {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "file";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "delete";
  if (line.startsWith("diff ") || line.startsWith("index ")) return "meta";
  return "context";
}

const graphLaneWidth = 14;
const graphRowHeight = 28;
const graphNodeRadius = 4;
const graphLeftPadding = 8;

// 图谱竖线调色板：
// - 共 38 种颜色（在原有 8 种基础上扩充 30 种），颜色饱和、明度适中，在浅色背景上清晰可辨。
// - 图谱按车道递增 colorIndex，相邻竖线拿到相邻索引；因此这里将颜色按「冷暖交替」排序，
//   保证任意两相邻竖线（相邻索引）颜色反差明显，便于分辨分支走向。
const sikaLaneColors = [
  // 0 冷/暖交替
  "#e63946",
  "#2a9d8f", // 红 / 青绿
  "#f77f00",
  "#3a86ff", // 橙 / 蓝
  "#fcbf49",
  "#2ecc71", // 琥珀 / 绿
  "#ff6b6b",
  "#8e44ad", // 珊瑚 / 紫
  "#e84393",
  "#023e8a", // 品红 / 藏蓝
  "#ffb703",
  "#00b4d8", // 金黄 / 天蓝
  "#f72585",
  "#8338ec", // 洋红 / 紫罗兰
  "#d62828",
  "#457b9d", // 深红 / 钢蓝
  "#ff8f66",
  "#16c79a", // 蜜桃 / 水绿
  "#ff4d6d",
  "#5c7cfa", // 玫红 / 靛蓝
  "#e85d04",
  "#3eb489", // 焦橙 / 薄荷绿
  "#b5179e",
  "#00bbf9", // 兰花紫 / 晴空蓝
  "#ff5400",
  "#38b000", // 橙红 / 亮绿
  "#7b2cbf",
  "#f8961e", // 紫 / 亮橙
  "#9d0208",
  "#56cfe1", // 暗红 / 浅青
  "#f94144",
  "#277da1", // 红 / 蓝
  "#90be6d",
  "#f9844a", // 浅绿 / 橙
  "#577590",
  "#f3722c", // 石板蓝 / 橙
  "#43aa8b",
  "#f9c74f", // 绿 / 黄
];

type SikaGraphConnection = {
  fromLane: number;
  toLane: number;
  fromRow: number;
  toRow: number;
  type: "straight" | "merge-in" | "branch-out";
  colorIndex: number;
};
type SikaGraphCommit = GitTreeCommit & {
  lane?: number;
  laneColor?: number;
  connections?: SikaGraphConnection[];
  isHead?: boolean;
};
type SikaGraphPath = {
  key: string;
  d: string;
  color: string;
  colorIndex: number;
  fromLane: number;
  toLane: number;
};
type SikaGraphNode = {
  key: string;
  x: number;
  y: number;
  r: number;
  color: string;
  fill: string;
  isHead: boolean;
  isMerge: boolean;
};

type SikaGraphLayout = {
  commits: SikaGraphCommit[];
  totalLanes: number;
  width: number;
  height: number;
  paths: SikaGraphPath[];
  nodes: SikaGraphNode[];
};

function graphColor(colorIndex: number) {
  return sikaLaneColors[colorIndex % sikaLaneColors.length];
}

function graphX(lane: number) {
  return graphLeftPadding + lane * graphLaneWidth + graphLaneWidth / 2;
}

function graphY(row: number) {
  return row * graphRowHeight + graphRowHeight / 2;
}

function freeGraphLane(lanes: (string | null)[]) {
  for (let index = 0; index < lanes.length; index += 1) {
    if (lanes[index] === null) return index;
  }
  lanes.push(null);
  return lanes.length - 1;
}

function connectionPath(conn: SikaGraphConnection) {
  const fromX = graphX(conn.fromLane);
  const toX = graphX(conn.toLane);
  const fromY = graphY(conn.fromRow);
  const toY = graphY(conn.toRow);

  if (conn.type === "straight" && conn.fromLane === conn.toLane) {
    return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  }

  if (conn.type === "merge-in" && conn.fromRow === conn.toRow) {
    return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  }

  const dy = toY - fromY;
  return `M ${fromX} ${fromY} C ${fromX} ${fromY + dy * 0.8}, ${toX} ${toY - dy * 0.8}, ${toX} ${toY}`;
}

function graphPathRows(pathD: string) {
  const yValues = Array.from(pathD.matchAll(/[-\d.]+\s+([-\d.]+)/g))
    .map((match) => Number(match[1]))
    .filter(Number.isFinite);
  if (!yValues.length) return { start: 0, end: 0 };
  const minY = Math.min(...yValues);
  const maxY = Math.max(...yValues);
  return {
    start: Math.max(0, Math.floor(minY / graphRowHeight) - 1),
    end: Math.ceil(maxY / graphRowHeight) + 1,
  };
}

function commitParents(commit: GitTreeCommit) {
  return Array.isArray(commit.parents) ? commit.parents.filter(Boolean) : [];
}

function buildSikaGraphLayout(commits: GitTreeCommit[]): SikaGraphLayout {
  const activeLanes: (string | null)[] = [];
  const laneColors = new Map<number, number>();
  const branchLanes = new Set<number>();
  const graphCommits: SikaGraphCommit[] = [];
  const headHash = commits.find((commit) =>
    commit.refs.some((ref) => /(^| )HEAD( ->|$)/.test(ref)),
  )?.hash;
  let nextColor = 0;

  commits.forEach((commit, row) => {
    if (commit.isGraphLine) {
      graphCommits.push({ ...commit });
      return;
    }

    const parents = commitParents(commit);
    let lane = activeLanes.indexOf(commit.hash);

    if (lane === -1) {
      const parentLane = parents
        .map((parent) => activeLanes.indexOf(parent))
        .find((index) => index !== -1);
      lane = freeGraphLane(activeLanes);
      if (parentLane !== undefined && parentLane !== -1) branchLanes.add(lane);
    }

    activeLanes[lane] = null;

    if (!laneColors.has(lane)) {
      laneColors.set(lane, nextColor);
      nextColor += 1;
    }

    const laneColor = laneColors.get(lane) ?? 0;
    const connections: SikaGraphConnection[] = [];
    const lanesBeforeRow = new Set<number>();

    for (let index = 0; index < activeLanes.length; index += 1) {
      if (activeLanes[index] !== null && index !== lane)
        lanesBeforeRow.add(index);
    }

    for (let index = 0; index < activeLanes.length; index += 1) {
      if (index === lane || activeLanes[index] !== commit.hash) continue;

      if (branchLanes.has(index)) {
        connections.push({
          fromLane: lane,
          toLane: index,
          fromRow: row,
          toRow: row - 1,
          type: "branch-out",
          colorIndex: laneColors.get(index) ?? laneColor,
        });
        if (row > 0) {
          graphCommits[row - 1].connections = (
            graphCommits[row - 1].connections ?? []
          ).filter(
            (connection) =>
              !(
                connection.fromLane === index &&
                connection.toLane === index &&
                connection.type === "straight" &&
                connection.toRow === row
              ),
          );
        }
        branchLanes.delete(index);
      } else {
        connections.push({
          fromLane: index,
          toLane: lane,
          fromRow: row - 1,
          toRow: row,
          type: "merge-in",
          colorIndex: laneColors.get(index) ?? laneColor,
        });
        if (row > 0) {
          graphCommits[row - 1].connections = (
            graphCommits[row - 1].connections ?? []
          ).filter(
            (connection) =>
              !(
                connection.fromLane === index &&
                connection.toLane === index &&
                connection.type === "straight" &&
                connection.toRow === row
              ),
          );
        }
      }
      activeLanes[index] = null;
      lanesBeforeRow.delete(index);
    }

    const [firstParent, ...otherParents] = parents;
    if (firstParent) {
      activeLanes[lane] = firstParent;
      connections.push({
        fromLane: lane,
        toLane: lane,
        fromRow: row,
        toRow: row + 1,
        type: "straight",
        colorIndex: laneColor,
      });

      otherParents.forEach((parent) => {
        let parentLane = activeLanes.indexOf(parent);
        if (parentLane === -1) {
          parentLane = freeGraphLane(activeLanes);
          activeLanes[parentLane] = parent;
          if (!laneColors.has(parentLane)) {
            laneColors.set(parentLane, nextColor);
            nextColor += 1;
          }
        }
        connections.push({
          fromLane: lane,
          toLane: parentLane,
          fromRow: row,
          toRow: row + 1,
          type: "merge-in",
          colorIndex: laneColors.get(parentLane) ?? laneColor,
        });
      });
    }

    lanesBeforeRow.forEach((index) => {
      if (activeLanes[index] !== null) {
        connections.push({
          fromLane: index,
          toLane: index,
          fromRow: row,
          toRow: row + 1,
          type: "straight",
          colorIndex: laneColors.get(index) ?? 0,
        });
      }
    });

    graphCommits.push({
      ...commit,
      lane,
      laneColor,
      connections,
      isHead: commit.hash === headHash,
    });
  });

  const totalLanes = Math.max(activeLanes.length, 1);
  const width =
    graphLeftPadding + totalLanes * graphLaneWidth + graphLeftPadding;
  const height = Math.max(commits.length * graphRowHeight, graphRowHeight);
  const paths = graphCommits.flatMap((commit) =>
    (commit.connections ?? []).map((connection, index) => ({
      key: `${commit.hash}-${index}`,
      d: connectionPath(connection),
      color: graphColor(connection.colorIndex),
      colorIndex: connection.colorIndex,
      fromLane: connection.fromLane,
      toLane: connection.toLane,
    })),
  );
  const nodes = graphCommits.flatMap((commit, row) => {
    if (commit.isGraphLine || commit.lane === undefined) return [];
    const isMerge = commitParents(commit).length > 1;
    const r = commit.isHead || isMerge ? graphNodeRadius + 1 : graphNodeRadius;
    const color = graphColor(commit.laneColor ?? 0);
    return [
      {
        key: commit.hash,
        x: graphX(commit.lane),
        y: graphY(row),
        r,
        color,
        fill: commit.isHead || isMerge ? color : "#1e2036",
        isHead: Boolean(commit.isHead),
        isMerge,
      },
    ];
  });

  return { commits: graphCommits, totalLanes, width, height, paths, nodes };
}

function branchNodePath(prefix: string, node: GitTreeBranchNode) {
  return prefix ? `${prefix}/${node.name}` : node.name;
}

function filterBranchNames(branches: string[], keyword: string) {
  const normalizedKeyword = keyword.trim().toLowerCase();
  if (!normalizedKeyword) return branches;
  return branches.filter((branch) =>
    branch.toLowerCase().includes(normalizedKeyword),
  );
}

function buildBranchTree(branches: string[]) {
  const rootNodes: GitTreeBranchNode[] = [];
  const nodeMap = new Map<string, GitTreeBranchNode>();

  branches.forEach((branch) => {
    const parts = branch.split("/").filter(Boolean);
    let prefix = "";
    let siblings = rootNodes;

    parts.forEach((part) => {
      const path = prefix ? `${prefix}/${part}` : part;
      let node = nodeMap.get(path);

      if (!node) {
        node = { name: part, children: [] };
        nodeMap.set(path, node);
        siblings.push(node);
      }

      prefix = path;
      siblings = node.children;
    });
  });

  return rootNodes;
}

function filterBranchNodes(
  nodes: GitTreeBranchNode[],
  keyword: string,
  prefix = "",
): GitTreeBranchNode[] {
  const normalizedKeyword = keyword.trim().toLowerCase();
  if (!normalizedKeyword) return nodes;

  return nodes.flatMap((node) => {
    const path = branchNodePath(prefix, node);
    const filteredChildren = filterBranchNodes(node.children, keyword, path);
    const isMatched = path.toLowerCase().includes(normalizedKeyword);

    if (!isMatched && !filteredChildren.length) return [];
    return [
      {
        ...node,
        children: isMatched ? node.children : filteredChildren,
      },
    ];
  });
}

function isBranchOpen(path: string) {
  return openBranches.value[path] ?? true;
}

function isRemoteBranchOpen(path: string) {
  return remoteOpenBranches.value[path] ?? true;
}

function toggleBranch(path: string) {
  openBranches.value = { ...openBranches.value, [path]: !isBranchOpen(path) };
}

function toggleRemoteBranch(path: string) {
  remoteOpenBranches.value = {
    ...remoteOpenBranches.value,
    [path]: !isRemoteBranchOpen(path),
  };
}

function toggleLocalBranchSection() {
  localBranchSectionOpen.value = !localBranchSectionOpen.value;
}

function toggleRemoteBranchSection() {
  remoteBranchSectionOpen.value = !remoteBranchSectionOpen.value;
}

function clearBranchSelectTimer() {
  if (branchSelectTimer.value !== null) {
    window.clearTimeout(branchSelectTimer.value);
    branchSelectTimer.value = null;
  }
}

function scheduleBranchClick(
  path: string,
  hasChildren: boolean,
  remote = false,
) {
  clearBranchSelectTimer();
  branchSelectTimer.value = window.setTimeout(async () => {
    branchSelectTimer.value = null;

    if (hasChildren) {
      if (remote) {
        toggleRemoteBranch(path);
      } else {
        toggleBranch(path);
      }
      return;
    }

    // loading的展示
    if (selectedBranchName.value !== path) {
      commitLogLoadingContent.value = true;
    }

    // 切换到当前展示区域
    if (activeWorkspaceTab.value !== "history") {
      activeWorkspaceTab.value = "history";
    }

    // 先禁止滚动，切换完数据，200ms之后恢复
    tableLoadingAllow.value = false;
    await selectBranch(path, remote);
    setTimeout(() => {
      tableLoadingAllow.value = true;
    }, 200);
  }, branchSingleClickDelayMs);
}

function handleBranchClick(path: string, hasChildren: boolean, remote = false) {
  scheduleBranchClick(path, hasChildren, remote);
}

function openRemoteBranchCheckoutDialog(remoteBranch: string) {
  clearRemoteBranchCheckoutDialogTimer();
  const normalized = remoteBranch.trim();
  const remoteMeta = splitRemoteBranchName(normalized);
  remoteBranchCheckoutDialog.value = {
    visible: true,
    remoteBranch: normalized,
    newBranchName: localBranchNameFromRemoteBranch(
      normalized,
      remoteMeta.remote,
    ),
    trackRemote: true,
    remote: remoteMeta.remote,
    message: "",
  };
}

function closeRemoteBranchCheckoutDialog() {
  if (remoteBranchCheckoutLoading.value) return;
  clearRemoteBranchCheckoutDialogTimer();
  remoteBranchCheckoutDialog.value.visible = false;
}

async function confirmRemoteBranchCheckout() {
  const project = activeProject.value;
  if (!project || remoteBranchCheckoutLoading.value) return;

  const remoteBranch = remoteBranchCheckoutDialog.value.remoteBranch.trim();
  const newBranchName = remoteBranchCheckoutDialog.value.newBranchName.trim();
  if (!remoteBranch) {
    remoteBranchCheckoutDialog.value.message = gt(
      "messages.selectRemoteBranch",
    );
    return;
  }
  if (!newBranchName) {
    remoteBranchCheckoutDialog.value.message = gt(
      "messages.enterLocalBranchName",
    );
    return;
  }
  if (!isValidBranchName(newBranchName)) {
    remoteBranchCheckoutDialog.value.message = gt(
      "messages.invalidLocalBranchName",
    );
    return;
  }
  if (localBranchItems.value.includes(newBranchName)) {
    remoteBranchCheckoutDialog.value.message = gt("messages.localBranchExists");
    return;
  }

  remoteBranchCheckoutLoading.value = true;
  remoteBranchCheckoutDialog.value.message = gt("messages.checkingOutBranch");
  try {
    const abortTick = beginGitTreeAbortScope();
    const remote = remoteBranchCheckoutDialog.value.remote || "origin";
    const remoteBranchName = localBranchNameFromRemoteBranch(
      remoteBranch,
      remote,
    );
    const remoteFullName = `${remote}/${remoteBranchName}`;
    const baseBranch = remoteBranchCheckoutDialog.value.trackRemote
      ? remoteFullName
      : undefined;
    await bridge.agent.switchGitBranch(
      project.projectId,
      newBranchName,
      baseBranch,
    );
    remoteBranchCheckoutDialog.value.message = gt("messages.checkedOutBranch", {
      branch: newBranchName,
    });
    selectedBranchName.value = newBranchName;
    selectedCommitHash.value = "";
    selectedFilePath.value = "";
    // 期间若已切换项目，跳过收尾刷新（requestSeq 已失效，回包会被丢弃）。
    if (isGitTreeAborted(abortTick)) return;
    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, gitTreeRequestSeq.value),
      loadGitTreeLocalBranches(project.projectId, gitTreeRequestSeq.value),
      loadGitTreeRemoteBranches(project.projectId, gitTreeRequestSeq.value),
      loadGitTreeCommitLog(project.projectId, "", "", gitTreeRequestSeq.value, {
        preferredBranch: newBranchName,
      }),
    ]);
    await loadGitTreeBranchUpstreams(
      project.projectId,
      gitTreeRequestSeq.value,
    );
    clearRemoteBranchCheckoutDialogTimer();
    remoteBranchCheckoutDialogTimer.value = window.setTimeout(() => {
      remoteBranchCheckoutDialogTimer.value = null;
      closeRemoteBranchCheckoutDialog();
    }, 1800);
  } catch (e) {
    remoteBranchCheckoutDialog.value.message =
      e instanceof Error ? e.message : String(e);
  } finally {
    remoteBranchCheckoutLoading.value = false;
  }
}

function handleBranchDblClick(
  path: string,
  hasChildren: boolean,
  remote = false,
) {
  clearBranchSelectTimer();
  if (hasChildren) return;
  if (remote) {
    openRemoteBranchCheckoutDialog(path);
    return;
  }
  void switchCurrentBranch(path);
}

function clampProjectPaneWidth(width: number) {
  const shellWidth = gitTreeShellRef.value?.getBoundingClientRect().width ?? 0;
  const maxWidthByShell = shellWidth
    ? Math.max(minProjectPaneWidth, shellWidth - minWorkspaceWidth)
    : maxProjectPaneWidth;
  return Math.min(
    maxProjectPaneWidth,
    maxWidthByShell,
    Math.max(minProjectPaneWidth, width),
  );
}

function stopResizeProjectPane() {
  if (!isResizingProjectPane.value) return;
  isResizingProjectPane.value = false;
  window.removeEventListener("mousemove", resizeProjectPane);
  window.removeEventListener("mouseup", stopResizeProjectPane);
}

function resizeProjectPane(event: MouseEvent) {
  const left = gitTreeShellRef.value?.getBoundingClientRect().left ?? 0;
  projectPaneWidth.value = clampProjectPaneWidth(event.clientX - left);
}

function startResizeProjectPane(event: MouseEvent) {
  event.preventDefault();
  isResizingProjectPane.value = true;
  window.addEventListener("mousemove", resizeProjectPane);
  window.addEventListener("mouseup", stopResizeProjectPane);
}

function clampNavWidth(width: number) {
  return Math.min(maxNavWidth, Math.max(minNavWidth, width));
}

function stopResizeNav() {
  if (!isResizingNav.value) return;
  isResizingNav.value = false;
  window.removeEventListener("mousemove", resizeNav);
  window.removeEventListener("mouseup", stopResizeNav);
}

function resizeNav(event: MouseEvent) {
  const left = gitTreeMainRef.value?.getBoundingClientRect().left ?? 0;
  navWidth.value = clampNavWidth(event.clientX - left);
}

function startResizeNav(event: MouseEvent) {
  event.preventDefault();
  isResizingNav.value = true;
  window.addEventListener("mousemove", resizeNav);
  window.addEventListener("mouseup", stopResizeNav);
}

function clampDetailHeight(height: number) {
  const containerHeight =
    gitTreeContentRef.value?.getBoundingClientRect().height ?? 0;
  const maxDetailHeight = containerHeight
    ? Math.max(minDetailHeight, containerHeight - minLogHeight)
    : 560;
  return Math.min(maxDetailHeight, Math.max(minDetailHeight, height));
}

function stopResizeDetail() {
  if (!isResizingDetail.value) return;
  isResizingDetail.value = false;
  window.removeEventListener("mousemove", resizeDetail);
  window.removeEventListener("mouseup", stopResizeDetail);
}

function resizeDetail(event: MouseEvent) {
  const bottom = gitTreeContentRef.value?.getBoundingClientRect().bottom ?? 0;
  detailHeight.value = clampDetailHeight(bottom - event.clientY);
}

function startResizeDetail(event: MouseEvent) {
  event.preventDefault();
  isResizingDetail.value = true;
  window.addEventListener("mousemove", resizeDetail);
  window.addEventListener("mouseup", stopResizeDetail);
}

function clampDetailFileWidth(width: number) {
  const splitWidth = detailSplitRef.value?.getBoundingClientRect().width ?? 0;
  const maxWidthBySplit = splitWidth
    ? Math.max(minDetailFileWidth, splitWidth - minDiffWidth)
    : maxDetailFileWidth;
  return Math.min(
    maxDetailFileWidth,
    maxWidthBySplit,
    Math.max(minDetailFileWidth, width),
  );
}

function clampWorkspaceStatusFileWidth(width: number) {
  const splitWidth =
    workspaceStatusSplitRef.value?.getBoundingClientRect().width ?? 0;
  const maxWidthBySplit = splitWidth ? Math.max(260, splitWidth - 360) : 720;
  return Math.min(Math.max(260, maxWidthBySplit), Math.max(260, width));
}

function stopResizeDetailFile() {
  if (!isResizingDetailFile.value) return;
  isResizingDetailFile.value = false;
  window.removeEventListener("mousemove", resizeDetailFile);
  window.removeEventListener("mouseup", stopResizeDetailFile);
}

function resizeDetailFile(event: MouseEvent) {
  const left = detailSplitRef.value?.getBoundingClientRect().left ?? 0;
  detailFileWidth.value = clampDetailFileWidth(event.clientX - left);
}

function stopResizeWorkspaceStaging() {
  if (!isResizingWorkspaceStaging.value) return;
  isResizingWorkspaceStaging.value = false;
  window.removeEventListener("mousemove", resizeWorkspaceStaging);
  window.removeEventListener("mouseup", stopResizeWorkspaceStaging);
}

function resizeWorkspaceStaging(event: MouseEvent) {
  const container = workspaceStagingListRef.value;
  if (!container) return;
  const rect = container.getBoundingClientRect();
  const maxTopHeight = Math.max(
    minWorkspaceStagingSectionHeight,
    rect.height -
      workspaceStagingResizerHeight -
      minWorkspaceStagingSectionHeight,
  );
  workspaceStagingTopHeight.value = Math.min(
    maxTopHeight,
    Math.max(minWorkspaceStagingSectionHeight, event.clientY - rect.top),
  );
}

function startResizeWorkspaceStaging(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  isResizingWorkspaceStaging.value = true;
  window.addEventListener("mousemove", resizeWorkspaceStaging);
  window.addEventListener("mouseup", stopResizeWorkspaceStaging);
}

function stopResizeWorkspaceStatus() {
  if (!isResizingWorkspaceStatus.value) return;
  isResizingWorkspaceStatus.value = false;
  window.removeEventListener("mousemove", resizeWorkspaceStatus);
  window.removeEventListener("mouseup", stopResizeWorkspaceStatus);
}

function resizeWorkspaceStatus(event: MouseEvent) {
  const left = workspaceStatusSplitRef.value?.getBoundingClientRect().left ?? 0;
  workspaceStatusFileWidth.value = clampWorkspaceStatusFileWidth(
    event.clientX - left,
  );
}

function startResizeWorkspaceStatus(event: MouseEvent) {
  event.preventDefault();
  isResizingWorkspaceStatus.value = true;
  window.addEventListener("mousemove", resizeWorkspaceStatus);
  window.addEventListener("mouseup", stopResizeWorkspaceStatus);
}

function normalizeGitTreeSearchWidth(width: number) {
  return Number.isFinite(width) ? Math.max(0, width) : 0;
}

function stopResizeGitTreeSearchResult() {
  if (!isResizingGitTreeSearchResult.value) return;
  isResizingGitTreeSearchResult.value = false;
  window.removeEventListener("mousemove", resizeGitTreeSearchResult);
  window.removeEventListener("mouseup", stopResizeGitTreeSearchResult);
}

function resizeGitTreeSearchResult(event: MouseEvent) {
  const container = gitTreeSearchSplitRef.value;
  const left = container?.getBoundingClientRect().left ?? 0;
  const scrollLeft = container?.scrollLeft ?? 0;
  const nextResultWidth = normalizeGitTreeSearchWidth(
    event.clientX - left + scrollLeft,
  );
  const startTotalWidth =
    gitTreeSearchResizeState.value.resultWidth +
    gitTreeSearchResizeState.value.fileWidth;
  gitTreeSearchResultWidth.value = nextResultWidth;
  gitTreeSearchFileWidth.value = normalizeGitTreeSearchWidth(
    startTotalWidth - nextResultWidth,
  );
}

function startResizeGitTreeSearchResult(event: MouseEvent) {
  event.preventDefault();
  isResizingGitTreeSearchResult.value = true;
  gitTreeSearchResizeState.value = {
    resultWidth: gitTreeSearchResultWidth.value,
    fileWidth: gitTreeSearchFileWidth.value,
  };
  window.addEventListener("mousemove", resizeGitTreeSearchResult);
  window.addEventListener("mouseup", stopResizeGitTreeSearchResult);
}

function stopResizeGitTreeSearchFile() {
  if (!isResizingGitTreeSearchFile.value) return;
  isResizingGitTreeSearchFile.value = false;
  window.removeEventListener("mousemove", resizeGitTreeSearchFile);
  window.removeEventListener("mouseup", stopResizeGitTreeSearchFile);
}

function resizeGitTreeSearchFile(event: MouseEvent) {
  const container = gitTreeSearchSplitRef.value;
  const left = container?.getBoundingClientRect().left ?? 0;
  const scrollLeft = container?.scrollLeft ?? 0;
  const nextFileWidth = normalizeGitTreeSearchWidth(
    event.clientX - left + scrollLeft - gitTreeSearchResultWidth.value - 7,
  );
  gitTreeSearchFileWidth.value = nextFileWidth;
}

function startResizeGitTreeSearchFile(event: MouseEvent) {
  event.preventDefault();
  isResizingGitTreeSearchFile.value = true;
  window.addEventListener("mousemove", resizeGitTreeSearchFile);
  window.addEventListener("mouseup", stopResizeGitTreeSearchFile);
}

function clampLogColumnWidth(
  column: keyof typeof logColumnWidths.value,
  width: number,
) {
  const limits = {
    graph: [minLogGraphWidth, Number.POSITIVE_INFINITY],
    desc: [minLogDescWidth, Number.POSITIVE_INFINITY],
    hash: [minLogHashWidth, maxLogHashWidth],
    author: [minLogAuthorWidth, maxLogAuthorWidth],
    date: [minLogDateWidth, maxLogDateWidth],
  } as const;
  const [minWidth, maxWidth] = limits[column];
  return Math.min(maxWidth, Math.max(minWidth, width));
}

function stopResizeLogColumn() {
  if (!isResizingLogColumn.value) return;
  isResizingLogColumn.value = null;
  window.removeEventListener("mousemove", resizeLogColumn);
  window.removeEventListener("pointermove", resizeLogColumn);
  window.removeEventListener("mouseup", stopResizeLogColumn);
  window.removeEventListener("pointerup", stopResizeLogColumn);
  window.removeEventListener("pointercancel", stopResizeLogColumn);
}

function resizeLogColumn(event: MouseEvent | PointerEvent) {
  const column = isResizingLogColumn.value;
  if (!column) return;
  const delta = event.clientX - logColumnResizeStart.value.x;
  const startWidth = logColumnResizeStart.value.widths[column];
  logColumnWidths.value = {
    ...logColumnWidths.value,
    [column]: clampLogColumnWidth(column, startWidth + delta),
  };
}

function startResizeLogColumn(
  column: keyof typeof logColumnWidths.value,
  event: MouseEvent | PointerEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget;
  if ("pointerId" in event && target instanceof HTMLElement) {
    target.setPointerCapture?.(event.pointerId);
  }
  isResizingLogColumn.value = column;
  logColumnResizeStart.value = {
    x: event.clientX,
    widths: { ...logColumnWidths.value },
  };
  window.addEventListener("pointermove", resizeLogColumn);
  window.addEventListener("pointerup", stopResizeLogColumn);
  window.addEventListener("pointercancel", stopResizeLogColumn);
}

function startResizeDetailFile(event: MouseEvent) {
  event.preventDefault();
  isResizingDetailFile.value = true;
  window.addEventListener("mousemove", resizeDetailFile);
  window.addEventListener("mouseup", stopResizeDetailFile);
}

async function refreshProjects() {
  projectRefreshing.value = true;
  try {
    const summaries = await bridge.agent.listGitTreeProjects();
    projectSummaries.value = summaries;
    projectRepoState.value = {
      ...projectRepoState.value,
      ...Object.fromEntries(
        summaries.map((project) => [project.projectId, project.isRepo]),
      ),
    };
    // 左侧列表已由 listGitTreeProjects 一次算出 isRepo，无需再逐个项目异步复查。
  } catch {
    projectSummaries.value = props.projects;
  } finally {
    projectRefreshing.value = false;
  }
}

async function createGitTreeProject() {
  if (creatingProject.value) return;
  error.value = "";
  const rootPath = await bridge.app.pickDirectory().catch(() => null);
  if (!rootPath) return;
  const name =
    rootPath.split(/[\\/]/).filter(Boolean).at(-1) || gt("defaultProjectName");

  creatingProject.value = true;
  try {
    const project = await bridge.agent.createProject(name, rootPath);
    await refreshProjects();
    await selectProject(project.id);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    creatingProject.value = false;
  }
}

function loadGitTreeCurrentBranch(projectId: string, requestSeq: number) {
  return bridge.agent
    .getGitTreeCurrentBranch(projectId)
    .then((result) => {
      if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return;
      data.value = {
        ...data.value,
        currentBranch: result.currentBranch,
      };
      selectedBranchName.value =
        selectedBranchName.value || result.currentBranch;
      scrollCurrentLocalBranchIntoView(projectId);
    })
    .catch((e) => {
      if (isCurrentGitTreeRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    });
}

function loadGitTreeLocalBranches(projectId: string, requestSeq: number) {
  return bridge.agent
    .getGitTreeLocalBranches(projectId)
    .then((result) => {
      if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return;
      data.value = {
        ...data.value,
        localBranches: result.localBranches,
        branches: result.branches ?? data.value.branches,
      };
      scrollCurrentLocalBranchIntoView(projectId);

      loadGitTreeBranchUpstreams(projectId, requestSeq);
    })
    .catch((e) => {
      if (isCurrentGitTreeRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    });
}

function loadGitTreeRemoteBranches(projectId: string, requestSeq: number) {
  return bridge.agent
    .getGitTreeRemoteBranches(projectId)
    .then((result) => {
      if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return;
      data.value = {
        ...data.value,
        remoteBranches: result.remoteBranches,
      };
    })
    .catch((e) => {
      if (isCurrentGitTreeRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    });
}

async function loadGitTreeBranchUpstreams(
  projectId: string,
  requestSeq: number,
) {
  const branches = localBranchItems.value;
  if (!branches.length) {
    localBranchUpstreams.value = {};
    localBranchDivergences.value = {};
    return;
  }

  const seq = ++localBranchUpstreamSeq.value;
  try {
    const result = await bridge.agent.getGitTreeAllBranchUpstreams(
      projectId,
      branches,
    );
    const upstreamEntries = (result.items ?? []).map((item) => [
      item.branch,
      item,
    ] as const);
    if (
      !data.value ||
      !isCurrentGitTreeRequest(requestSeq) ||
      seq !== localBranchUpstreamSeq.value
    )
      return;
    localBranchUpstreams.value = Object.fromEntries(
      upstreamEntries.map(([branch, item]) => [
        branch,
        item.upstream || "",
      ]),
    );
    localBranchDivergences.value = Object.fromEntries(
      upstreamEntries.map(([branch, item]) => [
        branch,
        { ahead: item.ahead || 0, behind: item.behind || 0 },
      ]),
    );
  } catch {
    if (
      isCurrentGitTreeRequest(requestSeq) &&
      seq === localBranchUpstreamSeq.value
    ) {
      localBranchUpstreams.value = Object.fromEntries(
        branches.map((branch) => [branch, ""] as const),
      );
      localBranchDivergences.value = Object.fromEntries(
        branches.map((branch) => [branch, { ahead: 0, behind: 0 }] as const),
      );
    }
  }
}

function openBranchPath(branchName: string, remote: boolean) {
  const pathParts = branchName.split("/").filter(Boolean);
  const openState = remote ? remoteOpenBranches : openBranches;
  openState.value = {
    ...openState.value,
    ...Object.fromEntries(
      pathParts
        .slice(0, -1)
        .map((_, index) => [pathParts.slice(0, index + 1).join("/"), true]),
    ),
  };

  if (remote) {
    remoteBranchSectionOpen.value = true;
  } else {
    localBranchSectionOpen.value = true;
  }
}

async function scrollSelectedBranchIntoView(
  branchName = selectedBranchName.value || data.value?.currentBranch || "",
) {
  if (!branchName) return false;

  const remote = !localBranchItems.value.includes(branchName);
  branchFilterQuery.value = "";
  openBranchPath(branchName, remote);

  await nextTick();
  await sleep(240);

  const container = gitTreeNavRef.value?.querySelector<HTMLElement>(
    ".git-tree-nav-scroll",
  );
  if (!container) return false;
  const target = Array.from(
    container.querySelectorAll<HTMLElement>(
      `[data-branch-remote="${remote ? "true" : "false"}"][data-branch-path]`,
    ),
  ).find((element) => element.dataset.branchPath === branchName);
  if (!target) return false;

  target.scrollIntoView({
    behavior: "auto",
    block: "center",
    inline: "nearest",
  });
  return true;
}

async function scrollCurrentLocalBranchIntoView(
  projectId = activeProjectId.value,
) {
  if (!projectId || pendingCurrentBranchScrollProjectId.value !== projectId) {
    return;
  }
  const branchName = data.value?.currentBranch || selectedBranchName.value;
  if (!branchName) return;

  const didScroll = await scrollSelectedBranchIntoView(branchName);
  if (didScroll && pendingCurrentBranchScrollProjectId.value === projectId) {
    pendingCurrentBranchScrollProjectId.value = "";
  }
}

function resetCommitLogWindowState() {
  commitLogPage.value = 1;
  commitLogHasMore.value = false;
  commitLogHasMoreBefore.value = false;
  commitLogWindowStartIndex.value = 0;
  commitLogWindowEndIndex.value = 0;
  commitLogLoadingMore.value = false;
  commitLogLoadingDirection.value = "";
}

function loadGitTreeCommitLog(
  projectId: string,
  commitHash: string,
  filePath: string,
  requestSeq: number,
  options: {
    preferredBranch?: string;
    preferredCommit?: string | GitTreeCommit | null;
  } = {},
) {
  resetCommitLogWindowState();
  return bridge.agent
    .getGitTreeCommitLog(projectId, commitHash || undefined, 1)
    .then(async (result: any) => {
      console.log("result", result);
      if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return;
      const resultCommits = realGitTreeCommits(result.commits);
      let preferredCommit: GitTreeCommit | null = null;
      if (options.preferredCommit) {
        preferredCommit =
          typeof options.preferredCommit === "string"
            ? (resultCommits.find(
                (commit) =>
                  commit.hash === options.preferredCommit ||
                  commit.shortHash === options.preferredCommit,
              ) ?? null)
            : options.preferredCommit;
      }
      if (!preferredCommit && options.preferredBranch) {
        preferredCommit =
          resultCommits.find((commit) =>
            commitBelongsToBranch(commit, options.preferredBranch || ""),
          ) ?? null;
      }
      const selectedCommit = preferredCommit ?? result.selectedCommit;
      data.value = {
        ...data.value,
        commits: result.commits,
        selectedCommit,
      };
      syncMergeVersionCommitsFromHistory();
      commitLogPage.value = result.nextPage;
      commitLogHasMore.value = result.hasMore;
      commitLogHasMoreBefore.value = Boolean(result.hasMoreBefore);
      commitLogWindowStartIndex.value = result.windowStartIndex ?? 0;
      commitLogWindowEndIndex.value =
        result.windowEndIndex ?? realGitTreeCommits(result.commits).length;
      selectedCommitHash.value = selectedCommit?.hash ?? "";
      selectedFilePath.value = "";

      if (selectedCommit?.hash) {
        await loadCommitDetail(
          selectedCommit,
          preferredCommit ? "" : filePath || "",
        );
      }
      nextTick(() => {
        observeCommitLogBottom();
      });
    })
    .catch((e) => {
      if (isCurrentGitTreeRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    });
}

function uniqueNewCommitRows(commits: GitTreeCommit[]) {
  const existingHashes = new Set(
    (data.value?.commits ?? []).map((commit) => commit.hash).filter(Boolean),
  );
  return commits.filter(
    (commit) => commit.isGraphLine || !existingHashes.has(commit.hash),
  );
}

function takeCommitRowsByRealCount(
  commits: GitTreeCommit[],
  realCount: number,
) {
  if (realCount <= 0) return [];
  const rows: GitTreeCommit[] = [];
  let count = 0;
  for (const commit of commits) {
    rows.push(commit);
    if (!commit.isGraphLine) count += 1;
    if (count >= realCount) break;
  }
  return rows;
}

function appendCommitLogRows(
  commits: GitTreeCommit[],
  selectedCommit: GitTreeCommit | null = null,
) {
  if (!data.value || !commits.length) return 0;
  const realCount = commits.filter((commit) => !commit.isGraphLine).length;
  data.value = {
    ...data.value,
    commits: [...data.value.commits, ...commits],
    selectedCommit: data.value.selectedCommit ?? selectedCommit,
  };
  syncMergeVersionCommitsFromHistory();
  commitLogWindowEndIndex.value += realCount;
  return realCount;
}

function prependCommitLogRows(
  commits: GitTreeCommit[],
  selectedCommit: GitTreeCommit | null = null,
) {
  if (!data.value || !commits.length) return 0;
  const existingHashes = new Set(
    data.value.commits.map((commit) => commit.hash).filter(Boolean),
  );
  const nextRows = commits.filter(
    (commit) => commit.isGraphLine || !existingHashes.has(commit.hash),
  );
  if (!nextRows.length) return 0;
  const realCount = nextRows.filter((commit) => !commit.isGraphLine).length;
  data.value = {
    ...data.value,
    commits: [...nextRows, ...data.value.commits],
    selectedCommit: data.value.selectedCommit ?? selectedCommit,
  };
  commitLogWindowStartIndex.value = Math.max(
    0,
    commitLogWindowStartIndex.value - realCount,
  );
  return realCount;
}

function loadedCommitForBranch(branchName: string) {
  if (!data.value) return null;
  return (
    realGitTreeCommits(data.value.commits).find((commit) =>
      commitBelongsToBranch(commit, branchName),
    ) ?? null
  );
}

function countLoadedRealCommitsAfter(hash: string) {
  const commits = data.value?.commits ?? [];
  const index = commits.findIndex((commit) => commit.hash === hash);
  if (index < 0) return 0;
  return commits.slice(index + 1).filter((commit) => !commit.isGraphLine)
    .length;
}

async function fetchCommitLogPage(projectId: string, page: number) {
  return bridge.agent.getGitTreeCommitLog(projectId, undefined, page);
}

async function fetchCommitLogRange(
  projectId: string,
  startIndex: number,
  count: number,
) {
  return bridge.agent.getGitTreeCommitLogRange(projectId, startIndex, count);
}

async function loadCommitLogAroundBranch(
  projectId: string,
  branchName: string,
  requestSeq: number,
  branchLoadSeq = ++commitLogBranchLoadSeq.value,
) {
  resetCommitLogWindowState();
  commitLogLoadingMore.value = true;
  commitLogLoadingDirection.value = "";
  try {
    const result = await bridge.agent.getGitTreeCommitLogAroundRef(
      projectId,
      branchName,
      50,
      50,
    );
    if (
      !data.value ||
      !isCurrentGitTreeRequest(requestSeq) ||
      branchLoadSeq !== commitLogBranchLoadSeq.value
    ) {
      return null;
    }

    const targetCommit =
      result.selectedCommit ??
      realGitTreeCommits(result.commits).find((commit) =>
        commitBelongsToBranch(commit, branchName),
      ) ??
      null;

    data.value = {
      ...data.value,
      commits: result.commits,
      selectedCommit: targetCommit,
    };
    commitLogPage.value = result.nextPage;
    commitLogHasMore.value = Boolean(result.hasMore);
    commitLogHasMoreBefore.value = Boolean(result.hasMoreBefore);
    commitLogWindowStartIndex.value = result.windowStartIndex ?? 0;
    commitLogWindowEndIndex.value =
      result.windowEndIndex ?? realGitTreeCommits(result.commits).length;

    await nextTick();
    updateGitLogVirtualViewport();
    observeCommitLogBottom();
    return targetCommit;
  } finally {
    if (
      isCurrentGitTreeRequest(requestSeq) &&
      branchLoadSeq === commitLogBranchLoadSeq.value
    ) {
      commitLogLoadingMore.value = false;
      commitLogLoadingDirection.value = "";
    }
  }
}

async function loadMoreGitTreeCommitLog(
  options: {
    fromBranchContext?: boolean;
    maxRealCommits?: number;
    direction?: "before" | "after";
  } = {},
) {
  // 允许scroll的开关
  if (!tableLoadingAllow.value) return false;

  const project = activeProject.value;
  const direction = options.direction ?? "after";
  const canLoadMore =
    direction === "before"
      ? commitLogHasMoreBefore.value
      : commitLogHasMore.value;
  if (
    !project ||
    !data.value ||
    !canLoadMore ||
    commitLogLoadingMore.value ||
    (commitLogBranchLoading.value && !options.fromBranchContext)
  )
    return false;

  const requestSeq = gitTreeRequestSeq.value;
  const page = commitLogPage.value;
  const previousScrollHeight = gitLogTableRef.value?.scrollHeight ?? 0;
  const previousScrollTop = gitLogTableRef.value?.scrollTop ?? 0;

  // 获取当前可见的第一行commit hash
  const previousTopCommitHash =
    direction === "before" ? (visibleGraphRows.value[0]?.hash ?? "") : "";
  commitLogLoadingMore.value = true;
  commitLogLoadingDirection.value = direction;

  try {
    const result =
      direction === "before"
        ? await fetchCommitLogRange(
            project.projectId,
            Math.max(0, commitLogWindowStartIndex.value - 50),
            Math.min(50, commitLogWindowStartIndex.value),
          )
        : commitLogWindowStartIndex.value > 0
          ? await fetchCommitLogRange(
              project.projectId,
              commitLogWindowEndIndex.value,
              options.maxRealCommits ?? 50,
            )
          : await fetchCommitLogPage(project.projectId, page);
    if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return false;

    if (direction === "before") {
      const prependedRealCount = prependCommitLogRows(
        result.commits,
        result.selectedCommit,
      );
      commitLogHasMoreBefore.value = Boolean(result.hasMoreBefore);
      await nextTick();
      const container = gitLogTableRef.value;
      if (container) {
        const nextScrollHeight = container.scrollHeight;
        container.scrollTop =
          previousScrollTop +
          Math.max(0, nextScrollHeight - previousScrollHeight);

        updateGitLogVirtualViewport();
      }
      if (previousTopCommitHash) {
        await jumpToSelectedVersion(previousTopCommitHash);
        await sleep(0);
        flashCommitLogRow(previousTopCommitHash);
      }
      return prependedRealCount > 0;
    }

    const allNextCommits = uniqueNewCommitRows(result.commits);
    const nextCommits =
      options.maxRealCommits === undefined ||
      commitLogWindowStartIndex.value > 0
        ? allNextCommits
        : takeCommitRowsByRealCount(allNextCommits, options.maxRealCommits);
    const appendedRealCount = appendCommitLogRows(
      nextCommits,
      result.selectedCommit,
    );
    const appendedPartialPage = nextCommits.length < allNextCommits.length;

    if (commitLogWindowStartIndex.value > 0) {
      commitLogHasMore.value = Boolean(result.hasMore);
      commitLogWindowEndIndex.value =
        result.windowEndIndex ?? commitLogWindowEndIndex.value;
    } else {
      commitLogPage.value = appendedPartialPage ? page : result.nextPage;
      commitLogHasMore.value = appendedPartialPage || result.hasMore;
    }
    return appendedRealCount > 0 || nextCommits.length > 0;
  } catch (e) {
    if (isCurrentGitTreeRequest(requestSeq)) {
      error.value = e instanceof Error ? e.message : String(e);
    }
    return false;
  } finally {
    if (isCurrentGitTreeRequest(requestSeq)) {
      commitLogLoadingMore.value = false;
      commitLogLoadingDirection.value = "";
    }
  }
}

// 确保某个分支对应的 commit 已经加载到提交列表里。
// 如果当前 History 已有该分支的当前 commit，沿用原有逻辑补足少量上下文；
// 如果没有，则直接加载该 commit 前后各 50 条，整体替换 History，避免循环分页造成 DOM 过多。
async function ensureBranchHistoryContext(branchName: string) {
  const project = activeProject.value;
  if (!project || !data.value) return null;

  const requestSeq = gitTreeRequestSeq.value;
  const branchLoadSeq = ++commitLogBranchLoadSeq.value;
  commitLogBranchLoading.value = true;

  try {
    const targetCommit = loadedCommitForBranch(branchName);

    if (targetCommit) {
      while (
        countLoadedRealCommitsAfter(targetCommit.hash) <
          commitLogBranchContextRealCount &&
        commitLogHasMore.value &&
        data.value &&
        isCurrentGitTreeRequest(requestSeq) &&
        branchLoadSeq === commitLogBranchLoadSeq.value
      ) {
        const need =
          commitLogBranchContextRealCount -
          countLoadedRealCommitsAfter(targetCommit.hash);
        const appended = await loadMoreGitTreeCommitLog({
          fromBranchContext: true,
          maxRealCommits: need,
          direction: "after",
        });
        if (!appended) break;
      }

      return targetCommit;
    }

    return await loadCommitLogAroundBranch(
      project.projectId,
      branchName,
      requestSeq,
      branchLoadSeq,
    );
  } catch (e) {
    if (isCurrentGitTreeRequest(requestSeq)) {
      error.value = e instanceof Error ? e.message : String(e);
    }
    return null;
  } finally {
    if (isCurrentGitTreeRequest(requestSeq)) {
      commitLogLoadingMore.value = false;
    }
    if (branchLoadSeq === commitLogBranchLoadSeq.value) {
      commitLogBranchLoading.value = false;
    }
  }
}

function handleCommitLogScroll(event: Event) {
  const target = event.currentTarget as HTMLElement | null;
  if (!target) return;
  gitLogVirtualScrollTop.value = target.scrollTop;
  gitLogVirtualClientHeight.value = target.clientHeight;
  if (target.scrollTop <= 160) {
    void loadMoreGitTreeCommitLog({ direction: "before" });
    return;
  }
  const bottomDistance =
    target.scrollHeight - target.scrollTop - target.clientHeight;
  if (bottomDistance <= 160) {
    void loadMoreGitTreeCommitLog({ direction: "after" });
  }
}

function observeCommitLogBottom() {
  commitLogObserver.value?.disconnect();
  commitLogObserver.value = null;

  const root = gitLogTableRef.value;
  const target = commitLogBottomSentinelRef.value;
  if (!root || !target || typeof IntersectionObserver === "undefined") return;

  commitLogObserver.value = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void loadMoreGitTreeCommitLog({ direction: "after" });
      }
    },
    {
      root,
      rootMargin: "0px 0px 180px 0px",
      threshold: 0.01,
    },
  );

  commitLogObserver.value.observe(target);
}

function clearLoading(isDetailOnly: boolean, requestSeq: number) {
  if (isCurrentGitTreeRequest(requestSeq)) {
    if (isDetailOnly) {
      detailLoading.value = false;
    } else {
      loading.value = false;
    }
  }
}

// 项目切换后固定对齐到该仓库真实当前本地分支，而不是沿用上次点击/选中的分支。
async function goDefaultCommit(
  requestSeq: number,
  options: { historyAlreadyAligned?: boolean } = {},
) {
  if (!data.value || !isCurrentGitTreeRequest(requestSeq)) return;
  const currentBranch = data.value.currentBranch;
  if (!currentBranch) return;

  selectedBranchName.value = currentBranch;
  const targetCommit =
    (options.historyAlreadyAligned
      ? defaultCommitForBranch(data.value, currentBranch)
      : ((await ensureBranchHistoryContext(currentBranch)) ??
        defaultCommitForBranch(data.value, currentBranch))) || null;
  if (!data.value || !isCurrentGitTreeRequest(requestSeq) || !targetCommit)
    return;

  data.value = {
    ...data.value,
    selectedCommit: targetCommit,
  };
  const shouldReloadDetail = selectedCommitHash.value !== targetCommit.hash;

  selectedFilePath.value = "";
  if (shouldReloadDetail || !selectedFilesShow.value) {
    await loadCommitDetail(targetCommit, "");
  }

  await nextTick();
  selectedCommitHash.value = targetCommit.hash;
}

function currentBranchNavScrollTop() {
  return gitTreeNavRef.value?.querySelector<HTMLElement>(".git-tree-nav-scroll")
    ?.scrollTop;
}

async function restoreBranchNavScrollTop(scrollTop: number | undefined) {
  if (scrollTop === undefined) return;
  await nextTick();
  await sleep(0);

  const container = gitTreeNavRef.value?.querySelector<HTMLElement>(
    ".git-tree-nav-scroll",
  );
  if (!container) return;
  container.scrollTop = scrollTop;
}

async function loadGitTree(
  commitHash = selectedCommitHash.value,
  filePath = selectedFilePath.value,
  options: { detailOnly?: boolean; preserveNavScroll?: boolean } = {},
) {
  const project = activeProject.value;
  if (!project) return;
  const isDetailOnly = options.detailOnly === true && Boolean(data.value);
  const preservedNavScrollTop = options.preserveNavScroll
    ? currentBranchNavScrollTop()
    : undefined;
  if (isDetailOnly) {
    detailLoading.value = true;
  } else {
    loading.value = true;
  }
  const requestSeq = ++gitTreeRequestSeq.value;
  error.value = "";
  try {
    const next = await bridge.agent.getGitTreeData(
      project.projectId,
      commitHash || undefined,
      filePath || undefined,
    );
    if (!isCurrentGitTreeRequest(requestSeq)) return;

    data.value = next;
    selectedCommitHash.value = next.selectedCommit?.hash ?? "";
    selectedFilePath.value = "";

    const localBranchesPromise = loadGitTreeLocalBranches(
      project.projectId,
      requestSeq,
    );
    const remoteBranchesPromise = loadGitTreeRemoteBranches(
      project.projectId,
      requestSeq,
    );
    if (options.preserveNavScroll) {
      await Promise.all([localBranchesPromise, remoteBranchesPromise]);
    }

    await loadGitTreeCurrentBranch(project.projectId, requestSeq);

    const currentBranch = data.value?.currentBranch || "";
    if (currentBranch) {
      selectedBranchName.value = currentBranch;
    }

    await Promise.all([next.isRepo ? loadGitTreeStashes() : Promise.resolve()]);
    // 清除loading交互
    clearLoading(isDetailOnly, requestSeq);

    // 首次进入项目直接加载当前分支 commit 前后各 50 条，避免先加载最新 240 条后再二次跳转。
    await goDefaultCommit(requestSeq, {
      // historyAlreadyAligned: Boolean(currentBranch),
    });
    await restoreBranchNavScrollTop(preservedNavScrollTop);
  } catch (e) {
    if (isCurrentGitTreeRequest(requestSeq)) {
      error.value = e instanceof Error ? e.message : String(e);
    }

    clearLoading(isDetailOnly, requestSeq);
  } finally {
    // if (isCurrentGitTreeRequest(requestSeq)) {
    //   if (isDetailOnly) {
    //     detailLoading.value = false;
    //   } else {
    //     loading.value = false;
    //   }
    // }
  }
}

async function selectProject(projectId: string) {
  const selectedProject = sourceProjects.value.find(
    (project: any) => project.projectId === projectId,
  );
  if (selectedProject?.isRepo === false) return;
  if (
    activeProjectId.value === projectId &&
    data.value?.projectId === projectId
  )
    return;

  if (activeWorkspaceTab.value === "history" && activeProjectId.value) {
    saveHistoryScrollPosition(activeProjectId.value);
  }

  // 立刻中止上一个项目仍在进行的所有接口操作（history 分页 / 分支 / 详情 / 搜索 / stash 等），
  // 避免旧请求的回包回填到新项目，也避免旧读取继续占用 worker 拖慢新项目加载。
  abortPendingGitTreeRequests();

  activeProjectId.value = projectId;
  localBranchUpstreams.value = {};
  localBranchDivergences.value = {};
  commitMarks.value = [];
  void loadCommitMarks(projectId);
  
  gitTreeSearchResults.value = [];
  selectedSearchCommitHash.value = "";
  selectedSearchFilePath.value = "";
  searchSelectedCommitFiles.value = [];
  searchSelectedFilePatch.value = "";
  gitTreeSearchMessage.value = "";
  commitDetailCache.value = {};
  commitFilesCache.value = {};
  commitPatchCache.value = {};
  selectedCommitHash.value = "";
  selectedFilePath.value = "";
  selectedBranchName.value = "";
  selectedFilesShow.value = false;
  selectedFilePathShow.value = false;
  selectedLogBranch.value = "";
  pendingCurrentBranchScrollProjectId.value = projectId;

  // 针对首次，先禁止上下滚动加载，首轮数据加载完成后，再过200ms之后恢复。（避免首次向上加载两次数据）
  tableLoadingAllow.value = false;
  await loadGitTree("", "");

  setTimeout(() => {
    tableLoadingAllow.value = true;
  }, 200);
}

function loadCommitMeta(projectId: string, hash: string, requestSeq: number) {
  beginCommitDetailLoading();
  bridge.agent
    .getGitTreeCommitMeta(projectId, hash)
    .then((detail) => {
      updateSelectedCommitMeta(detail, requestSeq);
    })
    .catch((e) => {
      if (isCurrentCommitDetailRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    })
    .finally(() => {
      endCommitDetailLoading();
    });
}

function loadCommitFiles(projectId: string, commit: any, requestSeq: number) {
  beginCommitDetailLoading();
  // console.log("commit", commit);
  return bridge.agent
    .getGitTreeCommitFiles(projectId, JSON.stringify(toRaw(commit)))
    .then((detail: any) => {
      // console.log("detail", detail);
      // console.log('requestSeq', requestSeq)
      updateSelectedCommitFiles(detail, requestSeq);
      return detail;
    })
    .catch((e) => {
      if (isCurrentCommitDetailRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    })
    .finally(() => {
      endCommitDetailLoading();
    });
}

function loadCommitSelectedFilePath(
  projectId: string,
  hash: string,
  filePath: string,
  requestSeq: number,
) {
  beginCommitDetailLoading();
  return bridge.agent
    .getGitTreeCommitSelectedFilePath(projectId, hash, filePath || undefined)
    .then((detail) => {
      updateSelectedCommitFilePath(detail, requestSeq);
    })
    .catch((e) => {
      if (isCurrentCommitDetailRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    })
    .finally(() => {
      endCommitDetailLoading();
    });
}

function loadCommitPatch(
  projectId: string,
  commit: any,
  filePath: string,
  requestSeq: number,
) {
  beginCommitDetailLoading();
  return bridge.agent
    .getGitTreeCommitPatch(projectId, commit, filePath || undefined)
    .then((detail) => {
      updateSelectedCommitPatch(detail, requestSeq);
    })
    .catch((e) => {
      if (isCurrentCommitDetailRequest(requestSeq)) {
        error.value = e instanceof Error ? e.message : String(e);
      }
    })
    .finally(() => {
      endCommitDetailLoading();
    });
}

function normalizeSearchKeyword(value: string) {
  return value.trim().toLowerCase();
}

async function runGitTreeSearch() {
  const project = activeProject.value;
  if (!project || gitTreeSearchLoading.value) return;
  const keyword = normalizeSearchKeyword(gitTreeSearchQuery.value);
  if (!keyword && !gitTreeSearchDateFrom.value && !gitTreeSearchDateTo.value) {
    gitTreeSearchMessage.value = "请输入搜索内容或选择日期范围";
    return;
  }

  const requestSeq = ++gitTreeSearchSeq.value;
  const abortTick = beginGitTreeAbortScope();
  gitTreeSearchLoading.value = true;
  gitTreeSearchMessage.value = "正在搜索远端提交、路径和内容…";
  gitTreeSearchResults.value = [];
  selectedSearchCommitHash.value = "";
  selectedSearchFilePath.value = "";
  searchSelectedCommitFiles.value = [];
  searchSelectedFilePatch.value = "";
  error.value = "";

  try {
    const result = await bridge.agent.searchGitTreeCommits(project.projectId, {
      query: gitTreeSearchQuery.value,
      field: gitTreeSearchField.value,
      remoteScope: gitTreeSearchRemoteScope.value,
      dateFrom: gitTreeSearchDateFrom.value,
      dateTo: gitTreeSearchDateTo.value,
      limit: 120,
      maxCommits: 5000,
    });
    if (requestSeq !== gitTreeSearchSeq.value || isGitTreeAborted(abortTick))
      return;
    const results = result.results ?? [];
    gitTreeSearchResults.value = results;
    gitTreeSearchMessage.value = results.length
      ? `找到 ${results.length} 条匹配结果`
      : "没有找到匹配的远端提交";
    if (results[0]) {
      await selectGitTreeSearchResult(results[0]);
    }
  } catch (e) {
    if (requestSeq === gitTreeSearchSeq.value && !isGitTreeAborted(abortTick)) {
      handleGitTreeError(e, (message) => {
        gitTreeSearchMessage.value = message;
      });
    }
  } finally {
    if (requestSeq === gitTreeSearchSeq.value && !isGitTreeAborted(abortTick)) {
      gitTreeSearchLoading.value = false;
    }
  }
}

async function selectGitTreeSearchResult(
  result: GitTreeSearchResult,
  preferredFilePath = result.matchedFiles[0]?.filePath || "",
) {
  const project = activeProject.value;
  if (!project || !result.hash) return;
  const abortTick = beginGitTreeAbortScope();
  selectedSearchCommitHash.value = result.hash;
  searchDetailLoading.value = true;
  searchSelectedFilePatch.value = "";
  try {
    const filesResult = await bridge.agent.getGitTreeCommitFiles(
      project.projectId,
      JSON.stringify(toRaw(result)),
    );
    if (isGitTreeAborted(abortTick)) return;
    searchSelectedCommitFiles.value = filesResult.selectedCommitFiles ?? [];
    selectedSearchFilePath.value =
      preferredFilePath &&
      searchSelectedCommitFiles.value.some(
        (file) => file.filePath === preferredFilePath,
      )
        ? preferredFilePath
        : (searchSelectedCommitFiles.value[0]?.filePath ?? "");
    await loadGitTreeSearchFilePatch(selectedSearchFilePath.value);
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      gitTreeSearchMessage.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) searchDetailLoading.value = false;
  }
}

async function loadGitTreeSearchFilePatch(filePath: string) {
  const project = activeProject.value;
  const commit = selectedSearchResult.value;
  if (!project || !commit || !filePath) return;
  const abortTick = beginGitTreeAbortScope();
  selectedSearchFilePath.value = filePath;
  searchDetailLoading.value = true;
  try {
    const patchResult = await bridge.agent.getGitTreeCommitPatch(
      project.projectId,
      toRaw(commit) as any,
      filePath,
    );
    if (isGitTreeAborted(abortTick)) return;
    searchSelectedFilePatch.value = patchResult.selectedFilePatch || "";
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      searchSelectedFilePatch.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) searchDetailLoading.value = false;
  }
}

function openGitTreeSearchPanel() {
  if (activeWorkspaceTab.value === "history" && activeProjectId.value) {
    saveHistoryScrollPosition(activeProjectId.value);
  }
  activeWorkspaceTab.value = "search";
  if (!gitTreeSearchMessage.value) {
    gitTreeSearchMessage.value =
      "输入关键词后，可按提交信息、SHA、分支、文件变更、用户或内容搜索远端提交";
  }
}

function gitTreeSearchMatchedLabel(result: GitTreeSearchResult) {
  return result.matchedFields.length ? result.matchedFields.join("、") : "—";
}

async function loadCommitDetail(commit: any, filePath = "") {
  const hash = commit.hash;
  const project = activeProject.value;
  if (!project) return;
  const requestSeq = ++commitDetailRequestSeq.value;
  error.value = "";
  loadCommitMeta(project.projectId, hash, requestSeq);

  const commitFiles = await loadCommitFiles(
    project.projectId,
    commit,
    requestSeq,
  );
  selectedFilesShow.value = true;

  // 获取文件路径，并注入 selectedFilePath.value
  // loadCommitSelectedFilePath(project.projectId, hash, filePath, requestSeq);

  // 将第一个文件默认为当前选中的文件，获取文件路径，并注入 selectedFilePath.value
  const firstFilePath = {
    selectedFilePath: commitFiles?.selectedCommitFiles?.[0]?.filePath || "",
  };
  updateSelectedCommitFilePath(firstFilePath, requestSeq);
  // 显示文件路径dom
  selectedFilePathShow.value = true;

  const fpath = filePath || selectedFilePath.value;
  await loadCommitPatch(project.projectId, toRaw(commit), fpath, requestSeq);

  scrollCommitIntoViewIfNeeded(hash);
}

function selectCommit(commit: any) {
  if (commit.isGraphLine || !commit.hash) return;
  if (selectedCommitHash.value === commit.hash) return;
  // 清空文件列表
  selectedFilesShow.value = false;
  selectedFilePathShow.value = false;

  const hash = commit.hash;
  if (selectedCommitHash.value === hash) return;
  selectedCommitHash.value = hash;
  selectedFilePath.value = "";
  loadCommitDetail(commit, "");
}

function selectFile(filePath: string) {
  if (selectedFilePath.value === filePath) return;
  selectedFilePath.value = filePath;
  // loadCommitDetail(selectedCommitHash.value, filePath);

  // console.log("selectedCommitHash", selectedCommitHash.value);
  // console.log("selectedCommit", selectedCommit.value);

  const project = activeProject.value;
  const commit = selectedCommit.value;
  if (!project || !commit) return;
  const requestSeq = ++commitDetailRequestSeq.value;

  loadCommitPatch(project.projectId, toRaw(commit), filePath, requestSeq);
}

async function selectBranch(branchName: string, remote = false) {
  const targetBranchName = remote
    ? normalizeGitBranchName(branchName)
    : branchName;
  const isSameBranch = selectedBranchName.value === targetBranchName;
  selectedBranchName.value = targetBranchName;

  const targetCommit =
    (await ensureBranchHistoryContext(targetBranchName)) ??
    (data.value ? defaultCommitForBranch(data.value, targetBranchName) : "");

  if (!targetCommit) {
    commitLogLoadingContent.value = false;
    return;
  }

  // 同一个分支，且当前commit相同，则不重新加载
  if (isSameBranch && selectedCommitHash.value === targetCommit.hash) {
    commitLogLoadingContent.value = false;
    jumpToSelectedVersion();
    return;
  }

  data.value = {
    ...data.value!,
    selectedCommit: targetCommit,
  };
  selectedCommitHash.value = targetCommit.hash;
  selectedFilePath.value = "";

  selectedFilesShow.value = false;
  selectedFilePathShow.value = false;
  await loadCommitDetail(targetCommit, "");

  // 隐藏loading
  commitLogLoadingContent.value = false;
}

async function switchCurrentBranch(branchName: string) {
  console.log("branchName", branchName);

  const project = activeProject.value;
  if (!project || !canUseActiveRepo.value) return;
  if (data.value?.currentBranch === branchName) return;

  branchSwitching.value = true;
  branchSwitchingName.value = branchName;
  const requestSeq = ++gitTreeRequestSeq.value;
  try {
    await bridge.agent.switchGitBranch(project.projectId, branchName);
    selectedBranchName.value = branchName;
    selectedCommitHash.value = "";
    selectedFilePath.value = "";

    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, requestSeq),
      // loadGitTreeCommitLog(project.projectId, "", "", requestSeq, {
      //   preferredBranch: branchName,
      // }),
    ]);

    if (isCurrentGitTreeRequest(requestSeq)) {
      selectedBranchName.value = branchName;
      activeWorkspaceTab.value = "history";
    }

    // 切换分支后，切换对应commit
    await selectBranch(branchName);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    showBranchSwitchError(message, `git switch ${branchName}`);
  } finally {
    if (isCurrentGitTreeRequest(requestSeq)) {
      branchSwitching.value = false;
      branchSwitchingName.value = "";
    }
  }
}

async function openInFinder() {
  const project = activeProject.value;
  if (!project) return;
  await bridge.app
    .openProjectPath({ path: project.rootPath, app: "finder" })
    .catch(() => {});
}

async function openTerminal() {
  const project = activeProject.value;
  if (!project) return;
  await bridge.app
    .openProjectPath({ path: project.rootPath, app: "terminal" })
    .catch(() => {});
}

async function refreshAll() {
  await refreshProjects();
  await loadGitTree();
}

function clearWorkspaceStatusAutoRefreshTimer() {
  if (workspaceStatusAutoRefreshTimer.value !== null) {
    window.clearTimeout(workspaceStatusAutoRefreshTimer.value);
    workspaceStatusAutoRefreshTimer.value = null;
  }
}

function scheduleWorkspaceStatusAutoRefresh(delayMs = 120) {
  clearWorkspaceStatusAutoRefreshTimer();
  workspaceStatusAutoRefreshTimer.value = window.setTimeout(() => {
    workspaceStatusAutoRefreshTimer.value = null;
    void loadWorkspaceStatus();
  }, delayMs);
}

function clearRemoteGitTreeFetchTimer() {
  if (remoteGitTreeFetchTimer.value !== null) {
    window.clearTimeout(remoteGitTreeFetchTimer.value);
    remoteGitTreeFetchTimer.value = null;
  }
}

function scheduleRemoteGitTreeFetch(delayMs = 0) {
  clearRemoteGitTreeFetchTimer();
  remoteGitTreeFetchTimer.value = window.setTimeout(() => {
    remoteGitTreeFetchTimer.value = null;
    if (document.hidden || !activeProjectId.value) return;
    if (loading.value || detailLoading.value || fetchingProject.value) {
      scheduleRemoteGitTreeFetch(300);
      return;
    }
    void fetchGitTree({ silent: true });
  }, delayMs);
}

function handleWindowFocusAutoRefresh() {
  if (!activeProjectId.value) return;
  scheduleRemoteGitTreeFetch(0);
  scheduleWorkspaceStatusAutoRefresh(0);
}

async function fetchGitTree(options: { silent?: boolean } = {}) {
  const project = activeProject.value;
  if (!project || fetchingProject.value) return;
  const silent = options.silent === true;
  const abortTick = beginGitTreeAbortScope();
  fetchingProject.value = true;
  error.value = "";
  if (!silent) {
    detailLoading.value = true;
    showFetchGitTreeLoading();
  }

  try {
    const result = await bridge.agent.fetchGitTree(project.projectId);
    if (isGitTreeAborted(abortTick)) return;
    if (result?.summary) {
      projectRepoState.value = {
        ...projectRepoState.value,
        [result.summary.projectId]: result.summary.isRepo,
      };
      if (projectSummaries.value.length) {
        projectSummaries.value = projectSummaries.value.map((item) =>
          item.projectId === result.summary.projectId
            ? { ...item, ...result.summary }
            : item,
        );
      }
      if (data.value?.projectId === result.summary.projectId) {
        data.value = { ...data.value, ...result.summary };
      }
    }
    commitDetailCache.value = {};
    commitFilesCache.value = {};
    commitPatchCache.value = {};
    const requestSeq = ++gitTreeRequestSeq.value;
    const branchName =
      selectedBranchName.value || data.value?.currentBranch || "";

    await Promise.all([
      loadGitTreeCurrentBranch(project.projectId, requestSeq),
      loadGitTreeLocalBranches(project.projectId, requestSeq),
      loadGitTreeRemoteBranches(project.projectId, requestSeq),
      loadGitTreeStashes(),
    ]);

    let targetCommit: GitTreeCommit | null = null;
    if (branchName && isCurrentGitTreeRequest(requestSeq)) {
      selectedBranchName.value = branchName;
      targetCommit = await loadCommitLogAroundBranch(
        project.projectId,
        branchName,
        requestSeq,
      );
    } else if (isCurrentGitTreeRequest(requestSeq)) {
      await loadGitTreeCommitLog(project.projectId, "", "", requestSeq);
      targetCommit = data.value?.selectedCommit ?? null;
    }

    if (targetCommit && data.value && isCurrentGitTreeRequest(requestSeq)) {
      data.value = {
        ...data.value,
        selectedCommit: targetCommit,
      };
      // selectedCommitHash.value = "";
      // await nextTick();
      // selectedCommitHash.value = targetCommit.hash;

      // selectedFilePath.value = "";
      // selectedFilesShow.value = false;
      // selectedFilePathShow.value = false;
      // await loadCommitDetail(targetCommit, "");

      // 静默执行时候不显示详情，不重新更改 selectedCommitHash
      if (!silent) {
        selectedCommitHash.value = "";
        await nextTick();
        selectedCommitHash.value = targetCommit.hash;

        selectedFilePath.value = "";
        selectedFilesShow.value = false;
        selectedFilePathShow.value = false;
        await loadCommitDetail(targetCommit, "");
      }
    }

    commitLogLoadingContent.value = false;
    if (!silent) {
      showFetchGitTreeSuccess(result?.message || gt("messages.fetchDone"));
      await loadWorkspaceStatus();
    }
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    if (!silent) {
      handleGitTreeError(e, (message) => {
        error.value = message;
        showFetchGitTreeError(message);
      });
    }
  } finally {
    if (!isGitTreeAborted(abortTick)) {
      fetchingProject.value = false;
      if (!silent) detailLoading.value = false;
    }
  }
}

onMounted(async () => {
  window.addEventListener("click", handleBranchScopeGlobalClick);
  window.addEventListener("click", handleWorkspaceBulkActionGlobalClick);
  window.addEventListener("click", handleWorkspaceStatusTypeFilterGlobalClick);
  window.addEventListener("resize", handleGitLogResize);
  window.addEventListener("focus", handleWindowFocusAutoRefresh);
  document.addEventListener(
    "keydown",
    handleCopySelectedCommitShortcut,
    true,
  );

  void nextTick(updateGitLogVirtualViewport);
  initialLoading.value = true;
  // loading.value = true;
  // projectSummaries.value = props.projects;
  // // 先尝试用 props 里的 isRepo 状态
  // const firstGitProject = sourceProjects.value.find(
  //   (project) => project.isRepo !== false,
  // );
  // if (firstGitProject) {
  //   activeProjectId.value = firstGitProject.projectId;
  // }
  // // 再刷新一次，确保拿到最新的 repo 状态
  // await refreshProjects();
  // // 刷新后如果当前选中的不是 git 项目，则选中第一个 git 项目
  // const currentIsGit =
  //   projectRepoState.value[activeProjectId.value] !== false &&
  //   sourceProjects.value.find(
  //     (project) => project.projectId === activeProjectId.value,
  //   )?.isRepo !== false;
  // if (!currentIsGit) {
  //   const firstRepo = sourceProjects.value.find(
  //     (project) => projectRepoState.value[project.projectId] !== false,
  //   );
  //   if (firstRepo) {
  //     activeProjectId.value = firstRepo.projectId;
  //   }
  // }
  // 骨架屏结束，项目 repo 状态已就绪
  initialLoading.value = false;

  // 触发首次加载
  if (activeProjectId.value) {
    await selectProject(activeProjectId.value);
  }
});

watch(activeProjectId, (projectId) => {
  clearWorkspaceStatusAutoRefreshTimer();
  loadWorkspaceCommitPreferences(projectId);
  activeWorkspaceTab.value = "history";
  workspaceStatusFiles.value = [];
  workspaceStatusFileTypeFilter.value = "all";
  workspaceStatusTypeFilterMenuOpen.value = false;
  selectedWorkspaceFilePath.value = "";
  selectedWorkspaceFilePaths.value = {};
  workspaceBulkActionMenuOpen.value = false;
  workspaceCommitAiMenuOpen.value = false;
  workspaceBulkActionConfirmDialog.value.visible = false;
  workspaceFileActionConfirmDialog.value.visible = false;
  workspacePatch.value = "";
  gitTreeSearchResults.value = [];
  selectedSearchCommitHash.value = "";
  selectedSearchFilePath.value = "";
  searchSelectedCommitFiles.value = [];
  searchSelectedFilePatch.value = "";
  gitTreeSearchMessage.value = "";
  workspaceCommitter.value = null;
  workspaceMergeMessage.value = "";
  workspaceCommitMessage.value = "";
  workspaceCommitMessageText.value = "";
  stashItems.value = [];
  selectedStashRef.value = "";
  selectedStashPatch.value = "";
  closeStashContextMenu();
  closeWorkspaceFileContextMenu();
  closeGitTreeSearchCommitContextMenu();
  // 切换项目时收起两点筛查弹窗与选择器，避免旧项目的 commit 选项残留。
  closeCommitRangeDialog();
  resetCommitRangeSearchState();
});

onBeforeUnmount(() => {
  projectRepoCheckSeq.value += 1;
  projectRepoCheckingState.value = {};
  window.removeEventListener("click", handleBranchScopeGlobalClick);
  window.removeEventListener("click", handleWorkspaceBulkActionGlobalClick);
  window.removeEventListener(
    "click",
    handleWorkspaceStatusTypeFilterGlobalClick,
  );
  window.removeEventListener("resize", handleGitLogResize);
  window.removeEventListener("focus", handleWindowFocusAutoRefresh);
  document.removeEventListener(
    "keydown",
    handleCopySelectedCommitShortcut,
    true,
  );
  clearWorkspaceStatusAutoRefreshTimer();
  workspaceStatusRefreshPending = false;
  clearRemoteGitTreeFetchTimer();
  commitLogObserver.value?.disconnect();
  commitLogObserver.value = null;
  if (commitScrollTimer.value !== null) {
    window.clearTimeout(commitScrollTimer.value);
    commitScrollTimer.value = null;
  }
  if (commitLogFlashTimer.value !== null) {
    window.clearTimeout(commitLogFlashTimer.value);
    commitLogFlashTimer.value = null;
  }
  commitLogFlashHash.value = "";
  commitScrollInProgress.value = false;
  stopResizeProjectPane();
  stopResizeNav();
  stopResizeDetail();
  stopResizeDetailFile();
  stopResizeWorkspaceStatus();
  stopResizeWorkspaceStaging();
  clearBranchSelectTimer();
  clearFetchGitTreeDialogTimer();
  clearPullGitTreeDialogTimer();
  clearPushGitTreeDialogTimer();
  clearMergeGitTreeDialogTimer();
  clearBranchManageDialogTimer();
  clearRemoteBranchCheckoutDialogTimer();
  clearTrackRemoteBranchDialogTimer();
  closeTrackRemoteBranchDialog();
  closeStashContextMenu();
  closeProjectContextMenu();
  closeWorkspaceFileContextMenu();
  closeFileOpenMenu();
  closeWorkspaceBulkActionMenu();
  closeWorkspaceStagingViewMenu();
  closeWorkspaceCommitAiMenu();
  workspaceBulkActionConfirmDialog.value.visible = false;
  workspaceFileActionConfirmDialog.value.visible = false;
  workspaceHunkDiscardConfirmDialog.value.visible = false;
  closeBranchContextMenu();
  closeGitTreeSearchCommitContextMenu();
  closeBranchRenameDialog();
  closeCommitRangePicker();
  resetCommitRangeSearchState();
});
watch(
  () => props.projects,
  (projects) => {
    const cachedProjects = new Map(
      projectSummaries.value.map((project) => [project.projectId, project]),
    );
    projectSummaries.value = projects.map((project) => {
      const cachedProject = cachedProjects.get(project.projectId);
      return cachedProject ? { ...cachedProject, ...project } : project;
    });

    const currentProjects = sourceProjects.value;
    if (!currentProjects.length) {
      activeProjectId.value = "";
      data.value = null;
      return;
    }
    if (
      activeProjectId.value &&
      !currentProjects.some(
        (project) => project.projectId === activeProjectId.value,
      )
    ) {
      activeProjectId.value = "";
      commitDetailCache.value = {};
      selectedCommitHash.value = "";
      selectedFilePath.value = "";
      selectedBranchName.value = "";
      data.value = null;
    }
  },
  { deep: true },
);

function getGitLogTableStickyHeaderOffsetPx() {
  const rootFontSize =
    Number.parseFloat(
      window.getComputedStyle(document.documentElement).fontSize,
    ) || 16;
  return rootFontSize * 2.35;
}

function isElementInScrollViewport(
  element: HTMLElement,
  container: HTMLElement,
) {
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  // const stickyHeaderOffset = getGitLogTableStickyHeaderOffsetPx();
  const visibleTop = containerRect.top;

  return (
    elementRect.top >= visibleTop && elementRect.bottom <= containerRect.bottom
  );
}

function commitRowIndexByHash(commitHash: string) {
  return graphRows.value.findIndex((commit: any) => commit.hash === commitHash);
}

function commitRowTopByIndex(index: number) {
  return (
    gitLogVirtualHeaderHeight.value +
    index * graphRowHeight +
    getGitLogTableStickyHeaderOffsetPx()
  );
}

function updateGitLogVirtualViewport() {
  const container = gitLogTableRef.value;
  if (!container) return;
  gitLogVirtualScrollTop.value = container.scrollTop;
  gitLogVirtualClientHeight.value = container.clientHeight;
}

function flashCommitLogRow(commitHash: string) {
  if (!commitHash) return;
  if (commitLogFlashTimer.value !== null) {
    window.clearTimeout(commitLogFlashTimer.value);
    commitLogFlashTimer.value = null;
  }
  commitLogFlashHash.value = "";
  window.requestAnimationFrame(() => {
    commitLogFlashHash.value = commitHash;
    commitLogFlashTimer.value = window.setTimeout(() => {
      commitLogFlashHash.value = "";
      commitLogFlashTimer.value = null;
    }, 1000);
  });
}

function markCommitScrollInProgress(duration = 260) {
  commitScrollInProgress.value = true;
  if (commitScrollTimer.value !== null) {
    window.clearTimeout(commitScrollTimer.value);
  }
  commitScrollTimer.value = window.setTimeout(() => {
    commitScrollTimer.value = null;
    commitScrollInProgress.value = false;
  }, duration);
}

async function waitCommitScrollIdle(maxWait = 1200) {
  let waited = 0;
  while (commitScrollInProgress.value && waited < maxWait) {
    await sleep(40);
    waited += 40;
  }
}

function handleGitLogResize() {
  gitTreeViewportWidth.value = window.innerWidth;
  updateGitLogVirtualViewport();
}

function isCommitHashInGitLogViewport(
  commitHash: string,
  container: HTMLElement,
) {
  const row = commitRowRefs.value[commitHash];
  if (row) return isElementInScrollViewport(row, container);

  const rowIndex = commitRowIndexByHash(commitHash);
  if (rowIndex < 0) return null;

  // const stickyHeaderOffset = getGitLogTableStickyHeaderOffsetPx();
  const rowTop = commitRowTopByIndex(rowIndex);
  const rowBottom = rowTop;
  const visibleTop = container.scrollTop;
  const visibleBottom = container.scrollTop + container.clientHeight;

  return rowTop >= visibleTop && rowBottom <= visibleBottom;
}

async function scrollCommitIntoViewIfNeeded(
  commitHash: string,
  retryCount = 0,
) {
  await nextTick();
  await sleep();
  if (!commitHash) return;
  if (selectedCommitHash.value && selectedCommitHash.value !== commitHash)
    return;
  const container = gitLogTableRef.value;
  if (!container) return;
  updateGitLogVirtualViewport();

  if (isCommitHashInGitLogViewport(commitHash, container)) {
    // jumpToSelectedVersion();
    return;
  }

  let didStartScroll = false;
  const row = commitRowRefs.value[commitHash];
  if (row) {
    const containerRect = container.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const stickyHeaderOffset = getGitLogTableStickyHeaderOffsetPx();
    const visibleTop = containerRect.top + stickyHeaderOffset;
    const topDelta = rowRect.top - visibleTop;
    const bottomDelta = rowRect.bottom - containerRect.bottom;
    const rowOffset = graphRowHeight;
    const delta =
      topDelta < 0
        ? topDelta - rowOffset
        : bottomDelta > 0
          ? bottomDelta + rowOffset
          : 0;
    if (delta !== 0) {
      didStartScroll = true;
      markCommitScrollInProgress();
      container.scrollBy({ top: delta, behavior: "auto" });
    }
  } else {
    const rowIndex = commitRowIndexByHash(commitHash);
    if (rowIndex < 0) return;
    const stickyHeaderOffset = getGitLogTableStickyHeaderOffsetPx();
    const rowTop = commitRowTopByIndex(rowIndex);
    const rowBottom = rowTop + graphRowHeight;
    const visibleTop = container.scrollTop + stickyHeaderOffset;

    const rowOffset = graphRowHeight;
    const nextTop =
      rowTop < visibleTop
        ? rowTop - stickyHeaderOffset - rowOffset
        : rowBottom - container.clientHeight + rowOffset;
    didStartScroll = true;
    markCommitScrollInProgress();
    container.scrollTo({ top: Math.max(0, nextTop), behavior: "auto" });
  }

  if (didStartScroll) {
    await waitCommitScrollIdle();
  } else {
    await sleep(160);
  }
  await nextTick();
  updateGitLogVirtualViewport();
  // console.log('retryCount', retryCount)

  // 最多重试30次
  if (retryCount >= 30) return;
  if (commitScrollInProgress.value) {
    await waitCommitScrollIdle();
  }
  await scrollCommitIntoViewIfNeeded(commitHash, retryCount + 1);
}

async function jumpToSelectedVersion(targetHash?: string) {
  await nextTick();
  await sleep();

  const commitHash =
    typeof targetHash === "string" && targetHash
      ? targetHash
      : selectedCommitHash.value || selectedCommit.value?.hash || "";
  if (!commitHash) return;
  if (activeWorkspaceTab.value !== "history") {
    activeWorkspaceTab.value = "history";
  }

  const container = gitLogTableRef.value;
  if (!container) return;
  updateGitLogVirtualViewport();

  const rowIndex = commitRowIndexByHash(commitHash);
  if (rowIndex < 0) return;
  const stickyHeaderOffset = getGitLogTableStickyHeaderOffsetPx();
  const visibleHeight = container.clientHeight - stickyHeaderOffset;
  const targetTop =
    commitRowTopByIndex(rowIndex) -
    stickyHeaderOffset -
    Math.max(0, (visibleHeight - graphRowHeight) / 2);

  container.scrollTo({
    top: Math.max(0, targetTop),
    behavior: "smooth",
  });
}

watch(
  () => graphRows.value.length,
  () => {
    commitRowRefs.value = {};
    void nextTick(() => {
      updateGitLogVirtualViewport();
      observeCommitLogBottom();
    });
  },
);

// watch(
//   () => selectedCommitHash.value,
//   async (commitHash: any) => {
//     if (!commitHash) return;
//     await nextTick();
//     scrollCommitIntoViewIfNeeded(commitHash);
//   },
// );

function workspaceFileStatusLabel(file: GitTreeWorkspaceFile) {
  if (file.status === "??") return gt("status.fileStatus.untracked");
  if (workspaceFileIsConflict(file)) return gt("status.fileStatus.conflict");
  if (file.status.includes("A")) return gt("status.fileStatus.added");
  if (file.status.includes("D")) return gt("status.fileStatus.deleted");
  if (file.status.includes("R")) return gt("status.fileStatus.renamed");
  if (file.status.includes("C")) return gt("status.fileStatus.copied");
  return gt("status.fileStatus.modified");
}

function workspaceFileChangeSign(file: GitTreeWorkspaceFile) {
  if (file.status === "??") return "+";
  if (workspaceFileIsConflict(file)) return "!";
  if (file.status.includes("D")) return "-";
  return "…";
}

function workspaceFileChangeType(file: GitTreeWorkspaceFile) {
  const status = (file.status || "").trim().toUpperCase();
  if (status === "??") return "added";
  if (status.includes("U") || status === "AA" || status === "DD")
    return "conflict";
  if (status.includes("R")) return "renamed";
  if (status.includes("C")) return "copied";
  if (status.includes("A")) return "added";
  if (status.includes("D")) return "deleted";
  return "modified";
}

type WorkspaceFileTypeFilter =
  | "all"
  | "conflict"
  | "added"
  | "deleted"
  | "renamed"
  | "modified";

const workspaceFileTypeFilterOptions: {
  value: WorkspaceFileTypeFilter;
  labelKey: string;
  colorClass: string;
}[] = [
  { value: "all", labelKey: "allTypes", colorClass: "type-all" },
  { value: "conflict", labelKey: "conflict", colorClass: "type-conflict" },
  { value: "added", labelKey: "added", colorClass: "type-added" },
  { value: "deleted", labelKey: "deleted", colorClass: "type-deleted" },
  { value: "renamed", labelKey: "renamed", colorClass: "type-renamed" },
  { value: "modified", labelKey: "modified", colorClass: "type-modified" },
];

function workspaceFileTypeLabel(key: string) {
  if (key === "allTypes") return gt("status.allTypes");
  return gt(`status.fileStatus.${key}`);
}

const workspaceStatusTypeFilterLabel = computed(() => {
  const active = workspaceFileTypeFilterOptions.find(
    (option) => option.value === workspaceStatusFileTypeFilter.value,
  );
  return active
    ? workspaceFileTypeLabel(active.labelKey)
    : gt("status.allTypes");
});

function toggleWorkspaceStatusTypeFilterMenu() {
  workspaceStatusTypeFilterMenuOpen.value =
    !workspaceStatusTypeFilterMenuOpen.value;
}

function closeWorkspaceStatusTypeFilterMenu() {
  workspaceStatusTypeFilterMenuOpen.value = false;
}

function selectWorkspaceStatusTypeFilter(value: WorkspaceFileTypeFilter) {
  workspaceStatusFileTypeFilter.value = value;
  closeWorkspaceStatusTypeFilterMenu();
}

function handleWorkspaceStatusTypeFilterGlobalClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    workspaceStatusTypeFilterButtonRef.value?.contains(target) ||
    workspaceStatusTypeFilterMenuRef.value?.contains(target)
  ) {
    return;
  }
  closeWorkspaceStatusTypeFilterMenu();
}

const filteredWorkspaceStatusFiles = computed<GitTreeWorkspaceFile[]>(() => {
  if (workspaceStatusFileTypeFilter.value === "all") {
    return workspaceStatusFiles.value;
  }
  return workspaceStatusFiles.value.filter(
    (file) =>
      workspaceFileChangeType(file) === workspaceStatusFileTypeFilter.value,
  );
});

const fileTypeFilterCounts = computed<Record<string, number>>(() => {
  const counts: Record<string, number> = {
    all: workspaceStatusFiles.value.length,
  };
  workspaceStatusFiles.value.forEach((file) => {
    const type = workspaceFileChangeType(file);
    counts[type] = (counts[type] ?? 0) + 1;
  });
  return counts;
});

function workspaceFileIsConflict(file: GitTreeWorkspaceFile) {
  const status = (file.status || "").trim().toUpperCase();
  return status.includes("U") || status === "AA" || status === "DD";
}

function injectConflictCommitMessage() {
  if (!workspaceHasConflicts.value || workspaceCommitMessage.value.trim())
    return;
  const message = workspaceMergeMessage.value.trimEnd();
  workspaceCommitMessage.value =
    message || gt("commitBox.conflictMessagePlaceholder");
}

function stashDisplayName(stash: GitTreeStashItem) {
  return stash.subject || `stash@{${stash.index}}`;
}

async function loadGitTreeStashes(preferredRef = selectedStashRef.value) {
  const project = activeProject.value;
  if (!project || stashLoading.value || data.value?.isRepo === false) {
    stashItems.value = [];
    selectedStashRef.value = "";
    selectedStashPatch.value = "";
    return;
  }
  const abortTick = beginGitTreeAbortScope();
  stashLoading.value = true;
  try {
    const result = await bridge.agent.listGitTreeStashes(project.projectId);
    if (isGitTreeAborted(abortTick)) return;
    stashItems.value = result.stashes;
    selectedStashRef.value = result.stashes.some(
      (item) => item.ref === preferredRef,
    )
      ? preferredRef
      : (result.stashes[0]?.ref ?? "");
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      error.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) stashLoading.value = false;
  }
}

async function selectStash(stash: GitTreeStashItem) {
  activeWorkspaceTab.value = "stash";

  const project = activeProject.value;
  if (!project) return;
  const abortTick = beginGitTreeAbortScope();
  selectedStashRef.value = stash.ref;
  selectedStashPatch.value = "";
  detailLoading.value = true;
  try {
    const result = await bridge.agent.getGitTreeStashDetail(
      project.projectId,
      stash.ref,
    );
    if (isGitTreeAborted(abortTick)) return;
    selectedStashPatch.value = result.patch;
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      error.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) detailLoading.value = false;
  }
}

function openStashContextMenu(stash: GitTreeStashItem, event: MouseEvent) {
  event.preventDefault();
  selectedStashRef.value = stash.ref;
  stashContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    ref: stash.ref,
  };
}

/**
 * 打开左侧项目列表的右键菜单。
 * 右键不会顺带切换当前选中项目：只记录被右键项目的 id 与路径，
 * 菜单里的操作（如用 SourceTree 打开）针对的是「被右键的那个项目」。
 */
function openProjectContextMenu(
  project: GitTreeProjectSummary,
  event: MouseEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  closeProjectContextMenu();
  closeBranchContextMenu();
  closeStashContextMenu();
  closeWorkspaceFileContextMenu();
  closeFileOpenMenu();
  projectContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    projectId: project.projectId,
    rootPath: project.rootPath || "",
  };
}

function closeProjectContextMenu() {
  projectContextMenu.value.visible = false;
}

/**
 * 「使用 SourceTree 打开」：等价于在终端执行 `stree <当前项目路径>`。
 * 命令行工具缺失时由主进程弹出安装引导弹窗（文案见主进程 SOURCETREE_CLI_MISSING_MESSAGE），
 * 渲染层不拦截、也不重复提示。
 */
async function openProjectWithSourceTree(projectId?: string) {
  const targetProjectId = projectId || projectContextMenu.value.projectId;
  const project = sourceProjects.value.find(
    (item) => item.projectId === targetProjectId,
  );
  const rootPath = project?.rootPath || projectContextMenu.value.rootPath;
  closeProjectContextMenu();
  if (!rootPath) return;
  await bridge.app
    .openProjectPath({ path: rootPath, app: "sourcetree" })
    .catch(() => {});
}

function closeWorkspaceFileContextMenu() {
  workspaceFileContextMenu.value.visible = false;
}

function toggleWorkspaceStagingViewMenu() {
  workspaceStagingViewMenuOpen.value = !workspaceStagingViewMenuOpen.value;
}

function closeWorkspaceStagingViewMenu() {
  workspaceStagingViewMenuOpen.value = false;
}

function selectWorkspaceStagingViewMode(mode: WorkspaceStagingViewMode) {
  workspaceStagingViewMode.value = mode;
  closeWorkspaceStagingViewMenu();
}

function toggleWorkspaceCommitAiMenu() {
  if (workspaceCommitLoading.value || workspaceCommitGenerating.value) return;
  workspaceCommitAiMenuOpen.value = !workspaceCommitAiMenuOpen.value;
}

function closeWorkspaceCommitAiMenu() {
  workspaceCommitAiMenuOpen.value = false;
}

function selectWorkspaceCommitPrefix(prefix: WorkspaceCommitPrefix) {
  workspaceCommitPrefix.value = prefix;
  writeProjectWorkspaceCommitPreference("prefix", prefix);
}

function selectWorkspaceCommitLanguage(language: WorkspaceCommitLanguage) {
  workspaceCommitLanguage.value = language;
  writeProjectWorkspaceCommitPreference("language", language);
}

function toggleWorkspaceBulkActionMenu() {
  if (!selectedWorkspaceFileCount.value || workspaceFileActionLoading.value)
    return;
  workspaceBulkActionMenuOpen.value = !workspaceBulkActionMenuOpen.value;
}

function closeWorkspaceBulkActionMenu() {
  workspaceBulkActionMenuOpen.value = false;
}

function selectedWorkspaceFilePathList() {
  return selectedWorkspaceFiles.value.map((file) => file.path);
}

function selectedWorkspaceFilePathsSummary(filePaths: string[]) {
  const visiblePaths = filePaths.slice(0, 5).join("\n");
  return filePaths.length > 5
    ? `${visiblePaths}\n${gt("summaries.moreFiles", { count: filePaths.length })}`
    : visiblePaths;
}

const workspaceBulkActionDialogTitle = computed(() =>
  workspaceBulkActionConfirmDialog.value.action === "discard"
    ? gt("dialogs.bulkDiscardTitle")
    : gt("dialogs.bulkRemoveTitle"),
);

const workspaceBulkActionDialogActionText = computed(() =>
  workspaceBulkActionConfirmDialog.value.action === "discard"
    ? gt("dialogs.discard")
    : gt("dialogs.remove"),
);

const workspaceBulkActionDialogTone = computed(() =>
  workspaceBulkActionConfirmDialog.value.action === "discard"
    ? "warning"
    : "danger",
);

const workspaceFileActionDialogTitle = computed(() =>
  workspaceFileActionConfirmDialog.value.action === "discard"
    ? gt("dialogs.discardFileTitle")
    : gt("dialogs.removeFileTitle"),
);

const workspaceFileActionDialogActionText = computed(() =>
  workspaceFileActionConfirmDialog.value.action === "discard"
    ? gt("dialogs.discard")
    : gt("dialogs.remove"),
);

const workspaceFileActionDialogTone = computed(() =>
  workspaceFileActionConfirmDialog.value.action === "discard"
    ? "warning"
    : "danger",
);

const workspaceBulkActionDialogVisiblePaths = computed(() =>
  workspaceBulkActionConfirmDialog.value.filePaths.slice(0, 6),
);

const workspaceBulkActionDialogHiddenCount = computed(() =>
  Math.max(0, workspaceBulkActionConfirmDialog.value.filePaths.length - 6),
);

function openWorkspaceBulkActionConfirmDialog(action: "discard" | "remove") {
  const filePaths = selectedWorkspaceFilePathList();
  if (!filePaths.length || workspaceFileActionLoading.value) return;
  closeWorkspaceBulkActionMenu();
  workspaceBulkActionConfirmDialog.value = {
    visible: true,
    action,
    filePaths,
  };
}

function closeWorkspaceBulkActionConfirmDialog() {
  if (workspaceFileActionLoading.value) return;
  workspaceBulkActionConfirmDialog.value.visible = false;
}

function openWorkspaceFileActionConfirmDialog(
  action: "discard" | "remove",
  filePath = workspaceFileContextMenu.value.filePath,
) {
  if (!filePath || workspaceFileActionLoading.value) return;
  closeWorkspaceFileContextMenu();
  workspaceFileActionConfirmDialog.value = {
    visible: true,
    action,
    filePath,
  };
}

function closeWorkspaceFileActionConfirmDialog() {
  if (workspaceFileActionLoading.value) return;
  workspaceFileActionConfirmDialog.value.visible = false;
}

function openWorkspaceFileContextMenu(
  file: GitTreeWorkspaceFile,
  event: MouseEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  selectedWorkspaceFilePath.value = file.path;
  workspaceFileContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    filePath: file.path,
  };
}

async function discardWorkspaceFile(
  filePath = workspaceFileContextMenu.value.filePath,
) {
  const project = activeProject.value;
  if (!project || !filePath || workspaceFileActionLoading.value) return;
  closeWorkspaceFileContextMenu();
  workspaceFileActionConfirmDialog.value.visible = false;
  const abortTick = beginGitTreeAbortScope();
  workspaceFileActionLoading.value = true;
  workspaceCommitMessageText.value = gt("messages.discardingFile");
  try {
    const result = await bridge.agent.discardGitTreeWorkspaceFile(
      project.projectId,
      filePath,
    );
    // 期间若已切换项目：丢弃旧项目回包，避免旧 summary 污染新项目界面。
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    workspaceCommitMessageText.value =
      result.message || gt("messages.discardedFile");
    await loadWorkspaceStatus("");
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceFileActionLoading.value = false;
  }
}

async function removeWorkspaceFile(
  filePath = workspaceFileContextMenu.value.filePath,
) {
  const project = activeProject.value;
  if (!project || !filePath || workspaceFileActionLoading.value) return;
  closeWorkspaceFileContextMenu();
  workspaceFileActionConfirmDialog.value.visible = false;
  const abortTick = beginGitTreeAbortScope();
  workspaceFileActionLoading.value = true;
  workspaceCommitMessageText.value = gt("messages.removingFile");
  try {
    const result = await bridge.agent.removeGitTreeWorkspaceFile(
      project.projectId,
      filePath,
    );
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    workspaceCommitMessageText.value =
      result.message || gt("messages.removedFile");
    await loadWorkspaceStatus("");
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceFileActionLoading.value = false;
  }
}

function openWorkspaceHunkDiscardConfirmDialog(
  hunkPatch: string,
  hunkKey: string,
) {
  if (!hunkPatch || workspaceHunkActionLoading.value) return;
  workspaceHunkDiscardConfirmDialog.value = {
    visible: true,
    hunkPatch,
    hunkKey,
  };
}

function closeWorkspaceHunkDiscardConfirmDialog() {
  if (workspaceHunkActionLoading.value) return;
  workspaceHunkDiscardConfirmDialog.value.visible = false;
}

async function discardWorkspaceHunk(
  hunkPatch = workspaceHunkDiscardConfirmDialog.value.hunkPatch,
  hunkKey = workspaceHunkDiscardConfirmDialog.value.hunkKey,
) {
  const project = activeProject.value;
  const filePath = selectedWorkspaceFilePath.value;
  if (!project || !filePath || !hunkPatch || workspaceHunkActionLoading.value) {
    return;
  }

  workspaceHunkDiscardConfirmDialog.value.visible = false;
  const abortTick = beginGitTreeAbortScope();
  workspaceHunkActionLoading.value = hunkKey;
  workspaceCommitMessageText.value = gt("messages.discardingHunk");
  try {
    const result = await bridge.agent.discardGitTreeWorkspaceHunk(
      project.projectId,
      { filePath, hunkPatch },
    );
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    workspaceCommitMessageText.value =
      result.message || gt("messages.discardedHunk");
    await loadWorkspaceStatus(filePath);
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceHunkActionLoading.value = "";
    workspaceHunkDiscardConfirmDialog.value = {
      visible: false,
      hunkPatch: "",
      hunkKey: "",
    };
  }
}

async function runWorkspaceBulkFileAction(
  action: "discard" | "remove",
  filePaths = selectedWorkspaceFilePathList(),
) {
  const project = activeProject.value;
  if (!project || !filePaths.length || workspaceFileActionLoading.value) return;

  closeWorkspaceBulkActionMenu();
  workspaceBulkActionConfirmDialog.value.visible = false;
  const actionText =
    action === "discard" ? gt("dialogs.discard") : gt("dialogs.remove");

  workspaceFileActionLoading.value = true;
  workspaceCommitMessageText.value = gt("messages.bulkFileActionProgress", {
    action: actionText,
    count: filePaths.length,
  });
  const abortTick = beginGitTreeAbortScope();
  let successCount = 0;
  const failedMessages: string[] = [];

  try {
    for (const filePath of filePaths) {
      if (isGitTreeAborted(abortTick)) return;
      try {
        const result =
          action === "discard"
            ? await bridge.agent.discardGitTreeWorkspaceFile(
                project.projectId,
                filePath,
              )
            : await bridge.agent.removeGitTreeWorkspaceFile(
                project.projectId,
                filePath,
              );
        if (isGitTreeAborted(abortTick)) return;
        data.value = data.value
          ? { ...data.value, ...result.summary }
          : data.value;
        successCount += 1;
      } catch (e) {
        failedMessages.push(
          `${filePath}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    workspaceCommitMessageText.value = failedMessages.length
      ? gt("messages.bulkFileActionDoneWithFailure", {
          action: actionText,
          success: successCount,
          failed: failedMessages.length,
          messages: failedMessages.join("\n"),
        })
      : gt("messages.bulkFileActionDone", {
          action: actionText,
          count: successCount,
        });
    await loadWorkspaceStatus("");
  } finally {
    workspaceFileActionLoading.value = false;
  }
}

function discardSelectedWorkspaceFiles() {
  openWorkspaceBulkActionConfirmDialog("discard");
}

function removeSelectedWorkspaceFiles() {
  openWorkspaceBulkActionConfirmDialog("remove");
}

function openWorkspaceDiscardAllConfirmDialog() {
  if (workspaceDiscardAllLoading.value) return;
  closeWorkspaceBulkActionMenu();
  workspaceDiscardAllConfirmDialog.value.visible = true;
}

function closeWorkspaceDiscardAllConfirmDialog() {
  if (workspaceDiscardAllLoading.value) return;
  workspaceDiscardAllConfirmDialog.value.visible = false;
}

async function confirmWorkspaceDiscardAll() {
  const project = activeProject.value;
  if (!project || workspaceDiscardAllLoading.value) return;
  workspaceDiscardAllConfirmDialog.value.visible = false;
  const abortTick = beginGitTreeAbortScope();
  workspaceDiscardAllLoading.value = true;
  workspaceCommitMessageText.value = gt("messages.discardingAll");
  try {
    const result = await bridge.agent.discardGitTreeAllWorkspaceChanges(
      project.projectId,
    );
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    workspaceCommitMessageText.value =
      result.message || gt("messages.discardedAll");
    await loadWorkspaceStatus("");
    await loadGitTreeStashes("");
    selectedStashPatch.value = "";
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceDiscardAllLoading.value = false;
  }
}

function confirmWorkspaceBulkAction() {
  const { action, filePaths } = workspaceBulkActionConfirmDialog.value;
  void runWorkspaceBulkFileAction(action, [...filePaths]);
}

async function revealWorkspaceFileInFinder(
  filePath = workspaceFileContextMenu.value.filePath,
) {
  const project = activeProject.value;
  if (!project || !filePath) return;
  closeWorkspaceFileContextMenu();
  await bridge.app
    .revealFileInFinder({
      rootPath: project.rootPath,
      filePath,
    })
    .catch((e) => {
      workspaceCommitMessageText.value =
        e instanceof Error ? e.message : String(e);
    });
}

function closeStashContextMenu() {
  stashContextMenu.value.visible = false;
}

function selectedStashNameByRef(ref: string) {
  return stashItems.value.find((item) => item.ref === ref)?.subject || ref;
}

function openStashCreateDialog() {
  if (!canCreateStash.value) return;
  stashCreateDialog.value = {
    visible: true,
    message: "",
    status: "",
  };
}

function closeStashCreateDialog() {
  if (stashOperationLoading.value) return;
  stashCreateDialog.value.visible = false;
}

function openStashApplyDialog(ref = selectedStashRef.value) {
  closeStashContextMenu();
  if (!ref) return;
  stashApplyDialog.value = {
    visible: true,
    ref,
    dropAfterApply: true,
    status: "",
  };
}

function closeStashApplyDialog() {
  if (stashOperationLoading.value) return;
  stashApplyDialog.value.visible = false;
}

function openStashDropDialog(ref = selectedStashRef.value) {
  closeStashContextMenu();
  if (!ref) return;
  stashDropDialog.value = {
    visible: true,
    ref,
    status: "",
  };
}

function closeStashDropDialog() {
  if (stashOperationLoading.value) return;
  stashDropDialog.value.visible = false;
}

async function confirmCreateStash() {
  const project = activeProject.value;
  if (!project || stashOperationLoading.value) return;
  const filePaths = workspaceStatusFiles.value
    .filter((file) => selectedWorkspaceFilePaths.value[file.path])
    .map((file) => file.path);
  if (!filePaths.length) {
    stashCreateDialog.value.status = gt("messages.selectFileToStash");
    return;
  }

  stashOperationLoading.value = true;
  const abortTick = beginGitTreeAbortScope();
  stashCreateDialog.value.status = gt("messages.stashing");
  try {
    const result = await bridge.agent.createGitTreeStash(project.projectId, {
      message: stashCreateDialog.value.message,
      filePaths,
    });
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    stashCreateDialog.value.status =
      result.message || gt("messages.stashSuccess");
    await loadWorkspaceStatus("");
    await loadGitTreeStashes(result.stash?.ref ?? "");
    await loadGitTree("", "", { detailOnly: true });
    stashCreateDialog.value.visible = false;
  } catch (e) {
    stashCreateDialog.value.status = e instanceof Error ? e.message : String(e);
  } finally {
    stashOperationLoading.value = false;
  }
}

async function confirmApplyStash() {
  const project = activeProject.value;
  if (!project || stashOperationLoading.value) return;
  stashOperationLoading.value = true;
  const abortTick = beginGitTreeAbortScope();
  stashApplyDialog.value.status = gt("messages.applyingStash");
  try {
    const result = await bridge.agent.applyGitTreeStash(project.projectId, {
      ref: stashApplyDialog.value.ref,
      dropAfterApply: stashApplyDialog.value.dropAfterApply,
    });
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    stashApplyDialog.value.status =
      result.message || gt("messages.applyStashSuccess");
    await loadWorkspaceStatus("");
    await loadGitTreeStashes("");
    selectedStashPatch.value = "";
    stashApplyDialog.value.visible = false;
  } catch (e) {
    stashApplyDialog.value.status = e instanceof Error ? e.message : String(e);
  } finally {
    stashOperationLoading.value = false;
  }
}

async function confirmDropStash() {
  const project = activeProject.value;
  if (!project || stashOperationLoading.value) return;
  stashOperationLoading.value = true;
  const abortTick = beginGitTreeAbortScope();
  stashDropDialog.value.status = gt("messages.droppingStash");
  try {
    const result = await bridge.agent.dropGitTreeStash(project.projectId, {
      ref: stashDropDialog.value.ref,
    });
    if (isGitTreeAborted(abortTick)) return;
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    stashDropDialog.value.status =
      result.message || gt("messages.dropStashSuccess");
    await loadGitTreeStashes("");
    selectedStashPatch.value = "";
    stashDropDialog.value.visible = false;
  } catch (e) {
    stashDropDialog.value.status = e instanceof Error ? e.message : String(e);
  } finally {
    stashOperationLoading.value = false;
  }
}

async function loadWorkspaceStatus(
  preferredFilePath = selectedWorkspaceFilePath.value,
) {
  const project = activeProject.value;
  if (!project) return;
  if (workspaceStatusLoading.value) {
    workspaceStatusRefreshPending = true;
    return;
  }
  workspaceStatusRefreshPending = false;
  const abortTick = beginGitTreeAbortScope();
  workspaceStatusLoading.value = true;
  workspaceCommitMessageText.value = "";
  try {
    const result = await bridge.agent.getGitTreeWorkspaceStatus(
      project.projectId,
    );
    if (isGitTreeAborted(abortTick)) return;
    workspaceStatusFiles.value = result.files;
    workspaceMergeMessage.value = result.mergeMessage ?? "";
    workspaceCommitter.value = result.committer ?? null;
    const selectedMap = { ...selectedWorkspaceFilePaths.value };
    result.files.forEach((file) => {
      if (selectedMap[file.path] === undefined) selectedMap[file.path] = true;
    });
    selectedWorkspaceFilePaths.value = Object.fromEntries(
      result.files.map((file) => [file.path, selectedMap[file.path] !== false]),
    );
    selectedWorkspaceFilePath.value = result.files.some(
      (file) => file.path === preferredFilePath,
    )
      ? preferredFilePath
      : (result.files[0]?.path ?? "");
    if (selectedWorkspaceFilePath.value) {
      await loadWorkspaceFilePatch(selectedWorkspaceFilePath.value);
    } else {
      workspacePatch.value = "";
    }
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    workspaceCommitter.value = null;
    workspaceMergeMessage.value = "";
    handleGitTreeError(e, (message) => {
      workspaceCommitMessageText.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) {
      workspaceStatusLoading.value = false;
      if (workspaceStatusRefreshPending) {
        workspaceStatusRefreshPending = false;
        scheduleWorkspaceStatusAutoRefresh(0);
      }
    }
  }
}

async function loadWorkspaceFilePatch(filePath: string) {
  const project = activeProject.value;
  if (!project || !filePath) return;
  const abortTick = beginGitTreeAbortScope();
  selectedWorkspaceFilePath.value = filePath;

  const workspaceFile = workspaceStatusFiles.value.find(
    (file) => file.path === filePath,
  );
  if (workspaceFile?.isBinary) {
    workspacePatch.value = "无可用预览";
    workspacePatchLoading.value = false;
    return;
  }

  workspacePatchLoading.value = true;
  try {
    const result = await bridge.agent.getGitTreeWorkspaceFilePatch(
      project.projectId,
      filePath,
    );
    if (isGitTreeAborted(abortTick)) return;
    workspacePatch.value = result.patch;
  } catch (e) {
    if (isGitTreeAborted(abortTick)) return;
    handleGitTreeError(e, (message) => {
      workspacePatch.value = message;
    });
  } finally {
    if (!isGitTreeAborted(abortTick)) workspacePatchLoading.value = false;
  }
}

function toggleWorkspaceFile(filePath: string) {
  selectedWorkspaceFilePaths.value = {
    ...selectedWorkspaceFilePaths.value,
    [filePath]: !selectedWorkspaceFilePaths.value[filePath],
  };
}

function setAllWorkspaceFiles(checked: boolean) {
  selectedWorkspaceFilePaths.value = Object.fromEntries(
    workspaceStatusFiles.value.map((file) => [file.path, checked]),
  );
}

function setWorkspaceFileGroupSelection(
  files: GitTreeWorkspaceFile[],
  checked: boolean,
) {
  selectedWorkspaceFilePaths.value = {
    ...selectedWorkspaceFilePaths.value,
    ...Object.fromEntries(files.map((file) => [file.path, checked])),
  };
}

async function generateWorkspaceCommitMessage() {
  const project = activeProject.value;
  if (
    !project ||
    workspaceCommitLoading.value ||
    workspaceCommitGenerating.value
  )
    return;
  if (!selectedWorkspaceFileCount.value) {
    workspaceCommitMessageText.value = gt("messages.selectFileToCommit");
    return;
  }

  closeWorkspaceCommitAiMenu();
  const abortTick = beginGitTreeAbortScope();
  workspaceCommitGenerating.value = true;
  workspaceCommitMessageText.value = gt("messages.generatingCommit");
  try {
    const message = await bridge.agent.generateGitCommitMessage(
      project.projectId,
      undefined,
      {
        prefix: workspaceCommitPrefix.value,
        language: workspaceCommitLanguage.value,
      },
    );
    // 期间若已切换项目：丢弃结果，避免旧项目的提交信息回填到新项目输入框。
    if (isGitTreeAborted(abortTick)) return;
    workspaceCommitMessage.value = message.trim();
    workspaceCommitMessageText.value = workspaceCommitMessage.value
      ? gt("messages.generatedCommit")
      : gt("messages.noCommitGenerated");
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceCommitGenerating.value = false;
  }
}

async function confirmWorkspaceCommit() {
  const project = activeProject.value;
  if (!project || workspaceCommitLoading.value) return;
  const message = workspaceCommitMessage.value.trim();
  if (!message) {
    workspaceCommitMessageText.value = gt("messages.enterCommitMessage");
    return;
  }
  const filePaths = workspaceStatusFiles.value
    .filter((file) => selectedWorkspaceFilePaths.value[file.path])
    .map((file) => file.path);
  if (!filePaths.length) {
    workspaceCommitMessageText.value = gt("messages.selectFileToCommit");
    return;
  }

  workspaceCommitLoading.value = true;
  workspaceCommitMessageText.value = gt("messages.committing");
  const abortTick = beginGitTreeAbortScope();
  try {
    const result = await bridge.agent.commitGitTreeWorkspace(
      project.projectId,
      {
        message,
        filePaths,
        shouldPush: workspaceCommitShouldPush.value,
        amend: workspaceCommitAmend.value,
        bypassHooks: workspaceCommitBypassHooks.value,
      },
    );
    workspaceCommitMessageText.value =
      result.message || gt("messages.commitSuccess", { commit: result.commit });
    workspaceCommitMessage.value = "";
    data.value = data.value ? { ...data.value, ...result.summary } : data.value;
    // 期间若已切换项目，跳过收尾刷新，避免旧项目的回包覆盖新项目。
    if (isGitTreeAborted(abortTick)) return;
    await loadWorkspaceStatus("");
    await loadGitTree("", "", {
      detailOnly: true,
      preserveNavScroll: true,
    });
    emit("git-tree-projects-changed");
  } catch (e) {
    workspaceCommitMessageText.value =
      e instanceof Error ? e.message : String(e);
  } finally {
    workspaceCommitLoading.value = false;
  }
}

function cancelWorkspaceCommit() {
  workspaceCommitMessage.value = "";
  workspaceCommitMessageText.value = "";
  workspaceCommitOptionsOpen.value = false;
  closeWorkspaceCommitAiMenu();
}

function openFileStatusPanel() {
  if (activeWorkspaceTab.value === "history" && activeProjectId.value) {
    saveHistoryScrollPosition(activeProjectId.value);
  }
  activeWorkspaceTab.value = "status";
  void loadWorkspaceStatus();
}

async function openHistoryPanel() {
  activeWorkspaceTab.value = "history";
  await restoreHistoryScrollPosition(activeProjectId.value);
}
</script>

<template>
  <div
    ref="gitTreeShellRef"
    class="git-tree-shell"
    :class="{ resizing: isResizingProjectPane }"
  >
    <aside
      class="git-tree-projects"
      :style="{ width: `${projectPaneWidth}px` }"
    >
      <header class="git-tree-blue-head">
        <strong><span class="source-mark">⑂</span>{{ gt("title") }}</strong>
      </header>
      <div class="git-tree-project-filter">
        <span class="project-title-chip">
          <span class="project-title-dot" aria-hidden="true"></span>
          <span class="project-title-text">{{ gt("projectGroupTitle") }}</span>
        </span>
        <!-- <button
          type="button"
          class="create-project-button"
          :disabled="creatingProject"
          title="选择本地目录并创建 AI-agent 项目"
          @click="createGitTreeProject"
        >
          {{ creatingProject ? "创建中…" : "新建…⌄" }}
        </button> -->
        <label class="project-search">
          <span>⌕</span>
          <input
            v-model="query"
            type="search"
            :placeholder="gt('projectSearchPlaceholder')"
          />
        </label>
      </div>
      <div class="git-tree-project-list">
        <template v-if="initialLoading">
          <div
            v-for="index in 4"
            :key="`skeleton-${index}`"
            class="git-tree-project-skeleton"
          >
            <span class="skeleton-icon"></span>
            <div class="skeleton-lines">
              <span class="skeleton-line skeleton-line-title"></span>
              <span class="skeleton-line skeleton-line-badge"></span>
            </div>
          </div>
        </template>
        <template v-else>
          <div
            v-for="section in filteredProjectSections"
            :key="section.key"
            class="git-tree-project-group"
          >
            <div
              v-if="section.showHeader && section.group"
              class="git-tree-project-group-header"
              :class="{ 'is-ungrouped': !section.group }"
            >
              <button
                type="button"
                class="git-tree-project-group-chevron"
                :aria-expanded="!isProjectGroupCollapsed(section.key)"
                @click="toggleProjectGroupCollapse(section.key)"
              >
                <svg
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  :class="{ collapsed: isProjectGroupCollapsed(section.key) }"
                >
                  <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
                </svg>
              </button>
              <button
                type="button"
                class="git-tree-project-group-name"
                @click="toggleProjectGroupCollapse(section.key)"
              >
                {{ section.name }}
              </button>
              <span v-if="section.group" class="git-tree-project-group-tag">
                {{ gt("groupTag") }}
              </span>
              <span class="git-tree-project-group-count">
                {{ section.projects.length }}
              </span>
            </div>
            <button
              v-for="project in section.projects"
              v-show="
                !section.showHeader || !isProjectGroupCollapsed(section.key)
              "
              :key="project.projectId"
              type="button"
              class="git-tree-project"
              :class="{
                active: activeProjectId === project.projectId,
                'is-grouped': Boolean(section.group),
              }"
              :disabled="project.isRepo === false"
              @click="selectProject(project.projectId)"
              @contextmenu="openProjectContextMenu(project, $event)"
            >
              <span class="repo-icon">&lt;/&gt;</span>
              <span class="repo-name">{{ project.name }}</span>
              <span class="project-badges">
                <small v-if="project.isRepo" class="git-badge">Git</small>
                <small v-else class="git-badge">{{ gt("nonGitBadge") }}</small>
              </span>
            </button>
            <p
              v-if="
                section.showHeader &&
                !section.projects.length &&
                !isProjectGroupCollapsed(section.key)
              "
              class="git-tree-project-group-empty"
            >
              {{ gt("noProjectsInGroup") }}
            </p>
            <div
              v-if="!section.group && filteredProjectSections.length > 1"
              class="git-tree-project-group-separator"
              aria-hidden="true"
            ></div>
          </div>
          <p v-if="!hasFilteredProjects" class="git-tree-empty">
            {{ gt("noProjects") }}
          </p>
        </template>
      </div>
    </aside>
    <button
      type="button"
      class="git-tree-project-resizer"
      :aria-label="gt('resizingProjectPane')"
      @mousedown="startResizeProjectPane"
    ></button>

    <section class="git-tree-workspace">
      <div
        v-if="loading"
        class="git-tree-loading-screen"
        aria-live="polite"
        aria-busy="true"
      >
        <div class="git-tree-loading-card">
          <button
            type="button"
            class="git-tree-loading-close-icon"
            :aria-label="gt('dialogs.close')"
            :title="gt('dialogs.close')"
            @click="closeLoadingScreen"
          >
            ×
          </button>
          <div class="git-tree-loading-spinner" aria-hidden="true"></div>
          <strong>{{ gt("loadingSwitchProjectTitle") }}</strong>
          <p>{{ gt("loadingSwitchProjectDesc") }}</p>
          <div class="git-tree-loading-skeleton" aria-hidden="true">
            <span></span>
            <span></span>
            <span></span>
            <span></span>
          </div>
        </div>
      </div>
      <div v-if="!activeProject" class="git-tree-home">
        <section class="git-tree-home-hero" :aria-label="gt('home.aria')">
          <div class="git-tree-home-copy">
            <span class="git-tree-home-kicker">Git-tree</span>
            <h2>{{ gt("home.title") }}</h2>
            <p>{{ gt("home.desc") }}</p>
            <div class="git-tree-home-stats" :aria-label="gt('home.statsAria')">
              <span>
                <b>{{ gitTreeHomeStats.total }}</b>
                <small>{{ gt("home.totalProjects") }}</small>
              </span>
              <span>
                <b>{{ gitTreeHomeStats.git }}</b>
                <small>{{ gt("home.gitRepos") }}</small>
              </span>
              <span>
                <b>{{ gitTreeHomeStats.checking }}</b>
                <small>{{ gt("home.checking") }}</small>
              </span>
              <span>
                <b>{{ gitTreeHomeStats.unavailable }}</b>
                <small>{{ gt("home.unavailable") }}</small>
              </span>
            </div>
          </div>
          <div class="git-tree-home-visual" aria-hidden="true">
            <div class="home-graph-line home-graph-line-main"></div>
            <div class="home-graph-line home-graph-line-branch"></div>
            <span class="home-graph-node node-one"></span>
            <span class="home-graph-node node-two"></span>
            <span class="home-graph-node node-three"></span>
            <span class="home-graph-node node-four"></span>
            <div class="home-commit-card home-commit-card-one">
              <em>main</em>
              <strong>feat: polish Git-tree workspace</strong>
              <small>7 commits ahead</small>
            </div>
            <div class="home-commit-card home-commit-card-two">
              <em>dev</em>
              <strong>merge remote changes</strong>
              <small>ready to review</small>
            </div>
          </div>
        </section>

        <section class="git-tree-home-body">
          <div class="git-tree-home-section-head">
            <strong>{{ gt("home.recentRepos") }}</strong>
            <span>{{
              gt("home.enterCount", { count: gitTreeHomeProjects.length })
            }}</span>
          </div>
          <div v-if="gitTreeHomeProjects.length" class="git-tree-home-repos">
            <button
              v-for="project in gitTreeHomeProjects"
              :key="project.projectId"
              type="button"
              class="git-tree-home-repo"
              @click="selectProject(project.projectId)"
            >
              <span class="home-repo-icon">&lt;/&gt;</span>
              <span>
                <strong>{{ project.name }}</strong>
                <small>{{ project.rootPath }}</small>
              </span>
              <b>{{ gt("home.enter") }}</b>
            </button>
          </div>
          <div v-else class="git-tree-home-empty">
            <strong>{{ gt("home.emptyTitle") }}</strong>
            <span>{{ gt("home.emptyDesc") }}</span>
          </div>
        </section>
      </div>
      <template v-else>
        <header class="git-tree-toolbar">
          <div class="git-window-title">
            <strong class="c-ellipsis-single"
              >{{ activeProject?.name || "Git-tree" }}
              <span>(Git)</span></strong
            >
          </div>
          <div class="git-tree-actions">
            <button
              type="button"
              :disabled="!canUseActiveRepo"
              @click="openFileStatusPanel"
            >
              <b>⊕</b><span>{{ gt("actions.commit") }}</span>
            </button>
            <button
              type="button"
              class="git-tree-action-btn"
              :disabled="!canUseActiveRepo"
              @click="openPullGitTreeDialog"
            >
              <small
                v-if="currentBranchDivergence.behind"
                class="action-count-badge"
                >{{ currentBranchDivergence.behind }}↓</small
              >
              <b>↓</b><span>{{ gt("actions.pull") }}</span>
            </button>
            <button
              type="button"
              class="git-tree-action-btn"
              :disabled="!canUseActiveRepo"
              @click="openPushGitTreeDialog"
            >
              <small
                v-if="currentBranchDivergence.ahead"
                class="action-count-badge"
                >{{ currentBranchDivergence.ahead }}↑</small
              >
              <b>↑</b><span>{{ gt("actions.push") }}</span>
            </button>
            <button
              type="button"
              :disabled="!activeProject || fetchingProject"
              @click="fetchGitTree()"
            >
              <b>⇣</b
              ><span>{{
                fetchingProject ? gt("actions.fetching") : gt("actions.fetch")
              }}</span>
            </button>
            <button
              type="button"
              :disabled="!canUseActiveRepo"
              @click="openBranchManageDialog('create')"
            >
              <b>⑂</b><span>{{ gt("actions.branch") }}</span>
            </button>
            <button
              type="button"
              class="git-tree-action-btn"
              :disabled="!canUseActiveRepo"
              @click="openMergeGitTreeDialog"
            >
              <b>⤨</b><span>{{ gt("actions.merge") }}</span>
            </button>
            <button
              type="button"
              class="git-tree-action-btn"
              :disabled="!canUseActiveRepo"
              @click="displayCommitMarkList"
            >
              <b>⚑</b><span>{{ gt("actions.commitMark") }}</span>
            </button>
            <button
              type="button"
              class="git-tree-action-btn"
              :disabled="!canUseActiveRepo"
              @click="displayCommitRangeDialog"
            >
              <b>↔</b><span>{{ gt("actions.commitRange") }}</span>
            </button>
            <button
              type="button"
              :disabled="!canUseActiveRepo || !canCreateStash"
              @click="openStashCreateDialog"
            >
              <b>▧</b><span>{{ gt("actions.stash") }}</span>
            </button>
            <button
              type="button"
              :disabled="!activeProject"
              @click="openInFinder"
            >
              <b>⌘</b><span>{{ gt("actions.showInFinder") }}</span>
            </button>
            <button
              type="button"
              :disabled="!activeProject"
              @click="openTerminal"
            >
              <b>▻</b><span>{{ gt("actions.terminal") }}</span>
            </button>
            <!-- <button
            type="button"
            :disabled="projectRefreshing"
            @click="refreshAll"
          >
            <b>⚙</b><span>{{ projectRefreshing ? "刷新中" : "设置" }}</span>
          </button> -->
          </div>
        </header>

        <div
          ref="gitTreeMainRef"
          class="git-tree-main"
          :class="{ resizing: isResizingNav }"
        >
          <aside
            ref="gitTreeNavRef"
            class="git-tree-nav"
            :style="{ width: `${navWidth}px` }"
          >
            <div class="git-nav-section git-tree-workspace-nav">
              <b>▣ {{ gt("nav.workspace") }}</b>
              <span
                class="c-cursor"
                :class="{ active: activeWorkspaceTab === 'status' }"
                @click="openFileStatusPanel"
                >{{ gt("nav.fileStatus") }}</span
              >
              <span
                class="c-cursor"
                :class="{ active: activeWorkspaceTab === 'history' }"
                @click="openHistoryPanel"
                >{{ gt("nav.history") }}</span
              >
              <span
                class="c-cursor"
                :class="{ active: activeWorkspaceTab === 'search' }"
                @click="openGitTreeSearchPanel"
                >搜索</span
              >
            </div>
            <div class="git-tree-nav-scroll">
              <div class="git-nav-section branches branch-panel">
                <button
                  type="button"
                  class="branch-section-title branch-section-toggle"
                  :class="{ expanded: localBranchSectionOpen }"
                  :aria-expanded="localBranchSectionOpen"
                  :title="
                    localBranchSectionOpen
                      ? gt('nav.collapseLocalBranches')
                      : gt('nav.expandLocalBranches')
                  "
                  @click="toggleLocalBranchSection"
                  @contextmenu="openBranchSectionContextMenu"
                >
                  <svg
                    viewBox="0 0 20 20"
                    aria-hidden="true"
                    class="branch-section-toggle-icon"
                  >
                    <path
                      d="M5.25 7.75 10 12.5l4.75-4.75"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                  ⑂ {{ gt("nav.localBranches") }}
                </button>
                <div
                  class="branch-section-body"
                  :class="{ open: localBranchSectionOpen }"
                >
                  <div class="branch-section-body-inner">
                    <template v-if="filteredBranchNodes?.length">
                      <GitTreeBranchTree
                        :nodes="filteredBranchNodes"
                        :selected-branch-name="selectedBranchName"
                        :current-branch="data?.currentBranch || ''"
                        :open-branches="openBranches"
                        :remote-open-branches="remoteOpenBranches"
                        :branch-divergences="branchDivergences"
                        :untracked-branches="untrackedLocalBranches"
                        @branch-click="handleBranchClick"
                        @branch-context-menu="openBranchContextMenu"
                        @branch-dblclick="handleBranchDblClick"
                      />
                    </template>
                    <template v-else>
                      <div class="git-tree-loading">
                        {{ gt("nav.loadingBranches") }}
                      </div>
                    </template>
                  </div>
                </div>
              </div>
              <div class="git-nav-section remote-branches branch-panel">
                <button
                  type="button"
                  class="branch-section-title branch-section-toggle"
                  :class="{ expanded: remoteBranchSectionOpen }"
                  :aria-expanded="remoteBranchSectionOpen"
                  :title="
                    remoteBranchSectionOpen
                      ? gt('nav.collapseRemoteBranches')
                      : gt('nav.expandRemoteBranches')
                  "
                  @click="toggleRemoteBranchSection"
                >
                  <svg
                    viewBox="0 0 20 20"
                    aria-hidden="true"
                    class="branch-section-toggle-icon"
                  >
                    <path
                      d="M5.25 7.75 10 12.5l4.75-4.75"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                  ☁ {{ gt("nav.remoteBranches") }}
                </button>
                <div
                  class="branch-section-body"
                  :class="{ open: remoteBranchSectionOpen }"
                >
                  <div class="branch-section-body-inner">
                    <template v-if="filteredRemoteBranchNodes?.length > 0">
                      <GitTreeBranchTree
                        :nodes="filteredRemoteBranchNodes"
                        remote
                        :selected-branch-name="selectedBranchName"
                        :current-branch="data?.currentBranch || ''"
                        :open-branches="openBranches"
                        :remote-open-branches="remoteOpenBranches"
                        :branch-divergences="branchDivergences"
                        :untracked-branches="untrackedLocalBranches"
                        @branch-click="handleBranchClick"
                        @branch-context-menu="openBranchContextMenu"
                        @branch-dblclick="handleBranchDblClick"
                      />
                    </template>
                    <template v-else>
                      <div class="git-tree-loading">
                        {{ gt("nav.branchLoading") }}
                      </div>
                    </template>
                  </div>
                </div>
              </div>
              <div class="git-nav-section stash-section">
                <b>▧ {{ gt("nav.stashes") }}</b>
                <div v-if="stashLoading" class="stash-empty">
                  {{ gt("nav.stashLoading") }}
                </div>
                <button
                  v-for="stash in stashItems"
                  v-else
                  :key="stash.ref"
                  type="button"
                  class="stash-item"
                  :class="{ active: selectedStashRef === stash.ref }"
                  :title="stashDisplayName(stash)"
                  @click="selectStash(stash)"
                  @contextmenu="openStashContextMenu(stash, $event)"
                >
                  {{ stashDisplayName(stash) }}
                </button>
                <div
                  v-if="!stashLoading && !stashItems.length"
                  class="stash-empty"
                >
                  {{ gt("nav.noStashes") }}
                </div>
              </div>
              <div class="branch-sidebar-tools">
                <label class="sidebar-filter"
                  ><span>⌕</span
                  ><input
                    v-model="branchFilterQuery"
                    type="search"
                    :placeholder="gt('nav.branchSearchPlaceholder')"
                /></label>
                <button
                  type="button"
                  class="branch-jump-selected-button"
                  :disabled="!selectedBranchName && !data?.currentBranch"
                  :aria-label="gt('branchTree.jumpSelected')"
                  @click="scrollSelectedBranchIntoView()"
                >
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    class="branch-jump-selected-icon"
                  >
                    <path
                      d="M12 4v13"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      stroke-linecap="round"
                    />
                    <path
                      d="m7.5 12.5 4.5 4.5 4.5-4.5"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M5 20h14"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      stroke-linecap="round"
                    />
                  </svg>
                  <span class="branch-jump-selected-tooltip" role="tooltip">
                    {{ gt("branchTree.jumpSelected") }}
                  </span>
                </button>
              </div>
              <div
                v-if="branchFilterQuery && !hasAnyBranch"
                class="branch-filter-empty"
              >
                {{ gt("nav.branchSearchEmpty") }}
              </div>
            </div>
          </aside>
          <button
            type="button"
            class="git-tree-nav-resizer"
            :aria-label="gt('resizingBranchPane')"
            @mousedown="startResizeNav"
          ></button>

          <section
            ref="gitTreeContentRef"
            class="git-tree-content"
            :class="{
              resizing: isResizingDetail,
              'status-mode': activeWorkspaceTab === 'status',
            }"
          >
            <div
              v-if="activeWorkspaceTab === 'history'"
              class="git-tree-filterbar"
            >
              <div class="filterbar-dropdown-wrap">
                <button
                  ref="branchScopeButtonRef"
                  type="button"
                  class="filterbar-dropdown"
                  :class="{ open: branchScopeMenuOpen }"
                  @click.stop="openBranchScopeMenu"
                >
                  <span>{{ selectedBranchScopeName }}</span>
                  <svg
                    viewBox="0 0 20 20"
                    aria-hidden="true"
                    class="filterbar-dropdown-icon"
                  >
                    <path
                      d="M6 8.5 10 12.5l4-4"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.9"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
                <Transition name="branch-scope-menu">
                  <div
                    v-if="branchScopeMenuOpen"
                    ref="branchScopeMenuRef"
                    class="filterbar-dropdown-menu"
                    @click.stop
                  >
                    <div class="filterbar-dropdown-search">
                      <span>⌕</span>
                      <input
                        ref="branchScopeSearchInputRef"
                        v-model="branchScopeSearch"
                        type="search"
                        :placeholder="gt('nav.branchSearchPlaceholder')"
                        @keydown.esc.stop="closeBranchScopeMenu"
                      />
                    </div>
                    <div class="filterbar-dropdown-list">
                      <button
                        type="button"
                        class="filterbar-dropdown-item"
                        :class="{
                          active:
                            selectedBranchScopeName ===
                            gt('filters.allBranches'),
                        }"
                        @click.stop="selectBranchScope('')"
                      >
                        {{ gt("filters.allBranches") }}
                      </button>
                      <button
                        v-for="branch in filteredLocalBranchNames"
                        :key="branch"
                        type="button"
                        class="filterbar-dropdown-item c-ellipsis-single"
                        :class="{ active: selectedBranchScopeName === branch }"
                        @click.stop="selectBranchScope(branch)"
                      >
                        {{ branch }}
                      </button>
                      <div
                        v-if="
                          branchScopeSearch && !filteredLocalBranchNames.length
                        "
                        class="filterbar-dropdown-empty"
                      >
                        {{ gt("nav.branchSearchEmpty") }}
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
              <div
                class="commit-filter-fields"
                :aria-label="gt('filters.aria')"
              >
                <label
                  class="commit-filter-field"
                  :data-tooltip="gt('filters.rangeTooltip')"
                >
                  <span>{{ gt("filters.description") }}</span>
                  <input
                    v-model="commitFilterDescription"
                    type="search"
                    :placeholder="gt('filters.fuzzy')"
                  />
                </label>
                <label
                  class="commit-filter-field"
                  :data-tooltip="gt('filters.rangeTooltip')"
                >
                  <span>{{ gt("filters.shortHash") }}</span>
                  <input
                    v-model="commitFilterShortHash"
                    type="search"
                    :placeholder="gt('filters.shortHashPlaceholder')"
                  />
                </label>
                <label
                  class="commit-filter-field"
                  :data-tooltip="gt('filters.rangeTooltip')"
                >
                  <span>{{ gt("filters.author") }}</span>
                  <input
                    v-model="commitFilterAuthor"
                    type="search"
                    :placeholder="gt('filters.fuzzy')"
                  />
                </label>
                <label
                  class="commit-filter-field commit-filter-date-field"
                  :data-tooltip="gt('filters.rangeTooltip')"
                >
                  <span>{{ gt("filters.date") }}</span>
                  <div class="commit-filter-date-control">
                    <button
                      type="button"
                      class="commit-filter-date-input"
                      @click.stop="openCommitFilterDatePicker"
                    >
                      <span>{{
                        commitFilterDate || gt("filters.datePlaceholder")
                      }}</span>
                      <svg
                        class="commit-filter-date-icon"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                      >
                        <rect
                          x="4.5"
                          y="5.5"
                          width="15"
                          height="14"
                          rx="2.5"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                        />
                        <path
                          d="M8 3.8v3.4M16 3.8v3.4M4.5 9.2h15"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                        />
                        <path
                          d="M8 13h2M12 13h2M16 13h1M8 16h2M12 16h2"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.7"
                          stroke-linecap="round"
                        />
                      </svg>
                    </button>
                    <div
                      v-if="commitFilterDatePickerOpen"
                      class="commit-filter-date-popover"
                      @click.stop
                    >
                      <div class="commit-filter-calendar-head">
                        <strong>{{ commitFilterDatePickerMonthLabel }}</strong>
                        <button
                          type="button"
                          @click="shiftCommitFilterDatePickerMonth(-1)"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          @click="shiftCommitFilterDatePickerMonth(1)"
                        >
                          ↓
                        </button>
                      </div>
                      <div class="commit-filter-calendar-weekdays">
                        <span
                          v-for="weekday in commitFilterWeekdays"
                          :key="weekday"
                          >{{ weekday }}</span
                        >
                      </div>
                      <div class="commit-filter-calendar-days">
                        <button
                          v-for="day in commitFilterDateCalendarDays"
                          :key="day.value"
                          type="button"
                          :class="{
                            muted: !day.currentMonth,
                            today: day.today,
                            selected: day.selected,
                          }"
                          @click="selectCommitFilterDate(day.value)"
                        >
                          {{ day.day }}
                        </button>
                      </div>
                      <footer>
                        <button type="button" @click="clearCommitFilterDate">
                          {{ gt("filters.clear") }}
                        </button>
                        <button
                          type="button"
                          @click="selectCommitFilterDate(todayDateString())"
                        >
                          {{ gt("filters.today") }}
                        </button>
                      </footer>
                    </div>
                  </div>
                </label>
              </div>
            </div>
            <div v-if="error" class="git-tree-error">{{ error }}</div>
            <div
              v-else-if="
                data?.projectId === activeProjectId && data?.isRepo === false
              "
              class="git-tree-loading"
            >
              {{ gt("status.projectNotRepo") }}
            </div>
            <template v-else>
              <div
                v-if="activeWorkspaceTab === 'status'"
                ref="workspaceStatusSplitRef"
                class="workspace-status-panel"
              >
                <aside
                  class="workspace-status-file-pane"
                  :class="{
                    'split-staging-view': workspaceStagingViewMode === 'split',
                  }"
                  :style="{ width: `${workspaceStatusFileWidth}px` }"
                >
                  <div class="workspace-status-toolbar">
                    <label
                      class="workspace-status-toolbar-title"
                      :data-tooltip="gt('status.pendingFilesSorted')"
                    >
                      <input
                        type="checkbox"
                        :checked="
                          workspaceStatusFiles.length > 0 &&
                          selectedWorkspaceFileCount ===
                            workspaceStatusFiles.length
                        "
                        :indeterminate.prop="
                          selectedWorkspaceFileCount > 0 &&
                          selectedWorkspaceFileCount <
                            workspaceStatusFiles.length
                        "
                        @change="
                          setAllWorkspaceFiles(
                            ($event.target as HTMLInputElement).checked,
                          )
                        "
                      />
                      <span>{{ gt("status.pendingFilesSorted") }}</span>
                    </label>
                    <div class="workspace-status-toolbar-actions">
                      <div class="workspace-staging-view-wrap">
                        <button
                          ref="workspaceStagingViewButtonRef"
                          type="button"
                          class="workspace-staging-view-button"
                          :class="{ open: workspaceStagingViewMenuOpen }"
                          :aria-label="gt('status.switchStagingView')"
                          @click.stop="toggleWorkspaceStagingViewMenu"
                        >
                          <span class="workspace-staging-view-icon">☰</span>
                          <svg viewBox="0 0 20 20" aria-hidden="true">
                            <path
                              d="M6 8.5 10 12.5l4-4"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            />
                          </svg>
                        </button>
                        <div
                          v-if="workspaceStagingViewMenuOpen"
                          ref="workspaceStagingViewMenuRef"
                          class="workspace-staging-view-menu"
                          @click.stop
                        >
                          <button
                            type="button"
                            :class="{
                              active: workspaceStagingViewMode === 'flat',
                            }"
                            @click="selectWorkspaceStagingViewMode('flat')"
                          >
                            <span class="workspace-staging-menu-check">{{
                              workspaceStagingViewMode === "flat" ? "✓" : ""
                            }}</span>
                            <span
                              class="workspace-staging-menu-icon flat"
                            ></span>
                            <span>{{ gt("status.flatStagingView") }}</span>
                          </button>
                          <button
                            type="button"
                            :class="{
                              active: workspaceStagingViewMode === 'split',
                            }"
                            @click="selectWorkspaceStagingViewMode('split')"
                          >
                            <span class="workspace-staging-menu-check">{{
                              workspaceStagingViewMode === "split" ? "✓" : ""
                            }}</span>
                            <span
                              class="workspace-staging-menu-icon split"
                            ></span>
                            <span>{{ gt("status.splitStagingView") }}</span>
                          </button>
                        </div>
                      </div>
                      <div
                        ref="workspaceStatusTypeFilterButtonRef"
                        class="workspace-status-type-filter"
                        :class="{ open: workspaceStatusTypeFilterMenuOpen }"
                      >
                        <button
                          type="button"
                          class="workspace-status-type-filter-trigger"
                          :class="{
                            'has-tooltip': !workspaceStatusTypeFilterMenuOpen,
                          }"
                          :data-tooltip="gt('status.filterByType')"
                          :aria-haspopup="'listbox'"
                          :aria-expanded="workspaceStatusTypeFilterMenuOpen"
                          @click.stop="toggleWorkspaceStatusTypeFilterMenu"
                        >
                          <span class="workspace-status-type-filter-label">{{
                            workspaceStatusTypeFilterLabel
                          }}</span>
                          <span class="workspace-status-type-filter-count">{{
                            fileTypeFilterCounts[
                              workspaceStatusFileTypeFilter
                            ] ?? 0
                          }}</span>
                          <svg
                            viewBox="0 0 20 20"
                            aria-hidden="true"
                            class="workspace-status-type-filter-icon"
                          >
                            <path
                              d="M6 8.5 10 12.5l4-4"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.9"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            />
                          </svg>
                        </button>
                        <Transition name="select-popover">
                          <div
                            v-if="workspaceStatusTypeFilterMenuOpen"
                            ref="workspaceStatusTypeFilterMenuRef"
                            class="workspace-status-type-filter-menu"
                            role="listbox"
                            @click.stop
                          >
                            <button
                              v-for="option in workspaceFileTypeFilterOptions"
                              :key="option.value"
                              type="button"
                              class="workspace-status-type-filter-option"
                              :class="[
                                option.colorClass,
                                {
                                  active:
                                    workspaceStatusFileTypeFilter ===
                                    option.value,
                                },
                              ]"
                              role="option"
                              :aria-selected="
                                workspaceStatusFileTypeFilter === option.value
                              "
                              @click="
                                selectWorkspaceStatusTypeFilter(option.value)
                              "
                            >
                              <span
                                class="workspace-status-type-filter-option-label"
                                >{{
                                  workspaceFileTypeLabel(option.labelKey)
                                }}</span
                              >
                              <span
                                class="workspace-status-type-filter-option-count"
                                >{{
                                  fileTypeFilterCounts[option.value] ?? 0
                                }}</span
                              >
                            </button>
                          </div>
                        </Transition>
                      </div>
                      <div class="workspace-bulk-action-wrap">
                        <button
                          ref="workspaceBulkActionButtonRef"
                          type="button"
                          class="workspace-bulk-action-button"
                          :class="{ open: workspaceBulkActionMenuOpen }"
                          :disabled="
                            !selectedWorkspaceFileCount ||
                            workspaceFileActionLoading
                          "
                          :aria-label="gt('status.bulkActions')"
                          @click.stop="toggleWorkspaceBulkActionMenu"
                        >
                          <span class="workspace-icon" aria-hidden="true"
                            >▤</span
                          >
                        </button>
                        <div
                          v-if="workspaceBulkActionMenuOpen"
                          ref="workspaceBulkActionMenuRef"
                          class="workspace-bulk-action-menu"
                          @click.stop
                        >
                          <button
                            type="button"
                            :disabled="workspaceFileActionLoading"
                            @click="discardSelectedWorkspaceFiles"
                          >
                            {{ gt("status.bulkDiscard") }}
                          </button>
                          <button
                            type="button"
                            :disabled="workspaceFileActionLoading"
                            @click="removeSelectedWorkspaceFiles"
                          >
                            {{ gt("status.bulkRemove") }}
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        class="workspace-status-refresh-button"
                        :aria-label="gt('actions.refresh')"
                        @click="loadWorkspaceStatus()"
                      >
                        <span class="workspace-icon" aria-hidden="true">↻</span>
                      </button>
                      <button
                        type="button"
                        class="workspace-discard-all-button"
                        :disabled="
                          workspaceDiscardAllLoading ||
                          workspaceStatusLoading ||
                          !workspaceStatusFiles.length
                        "
                        :aria-label="gt('status.discardAll')"
                        @click="openWorkspaceDiscardAllConfirmDialog"
                      >
                        <span class="workspace-icon" aria-hidden="true">⌫</span>
                      </button>
                    </div>
                  </div>
                  <div
                    ref="workspaceStagingListRef"
                    class="workspace-status-file-list"
                    :class="{
                      resizing: isResizingWorkspaceStaging,
                    }"
                    :style="
                      workspaceStagingViewMode === 'split'
                        ? {
                            '--workspace-staging-top-height': `${workspaceStagingTopHeight}px`,
                          }
                        : undefined
                    "
                  >
                    <div
                      v-if="workspaceStatusLoading"
                      class="git-tree-loading inline-detail-loading"
                    >
                      {{ gt("status.loadingFiles") }}
                    </div>
                    <div
                      v-else-if="!workspaceStatusFiles.length"
                      class="git-tree-loading inline-detail-loading"
                    >
                      {{ gt("status.cleanWorkspace") }}
                    </div>
                    <template v-else-if="workspaceStagingViewMode === 'split'">
                      <section class="workspace-staging-section staged">
                        <label class="workspace-staging-section-title">
                          <input
                            type="checkbox"
                            :checked="
                              stagedWorkspaceFileCount > 0 &&
                              stagedWorkspaceFiles.every(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              )
                            "
                            :indeterminate.prop="
                              stagedWorkspaceFiles.some(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              ) &&
                              !stagedWorkspaceFiles.every(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              )
                            "
                            :disabled="!stagedWorkspaceFileCount"
                            @change="
                              setWorkspaceFileGroupSelection(
                                stagedWorkspaceFiles,
                                ($event.target as HTMLInputElement).checked,
                              )
                            "
                          />
                          <span>{{ gt("status.stagedFiles") }}</span>
                        </label>
                        <div
                          v-if="!filteredStagedWorkspaceFileCount"
                          class="workspace-staging-empty"
                        >
                          {{ gt("status.noStagedFiles") }}
                        </div>
                        <button
                          v-for="file in filteredStagedWorkspaceFiles"
                          :key="`staged-${file.path}`"
                          type="button"
                          class="workspace-status-file-row"
                          :class="{
                            active: selectedWorkspaceFilePath === file.path,
                          }"
                          @click="loadWorkspaceFilePatch(file.path)"
                        >
                          <input
                            type="checkbox"
                            :checked="selectedWorkspaceFilePaths[file.path]"
                            @click.stop="toggleWorkspaceFile(file.path)"
                          />
                          <span
                            class="file-badge workspace-file-change-badge"
                            :class="`type-${workspaceFileChangeType(file)}`"
                            >{{ workspaceFileChangeSign(file) }}</span
                          >
                          <span
                            class="workspace-status-file-name"
                            :title="file.path"
                            >{{ file.path }}</span
                          >
                          <small>{{ workspaceFileStatusLabel(file) }}</small>
                          <span
                            class="git-file-open-button workspace-file-open-button"
                            role="button"
                            tabindex="0"
                            :aria-label="gt('status.openFile')"
                            @click.stop="openFileOpenMenu(file.path, $event)"
                          >
                            <svg viewBox="0 0 18 18" aria-hidden="true">
                              <path
                                d="M6.4 3.2h6.4v6.4"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                              />
                              <path
                                d="M12.6 3.4 5.2 10.8"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                              />
                              <path
                                d="M4.2 5.8H3.6a1.4 1.4 0 0 0-1.4 1.4v7.2a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4v-.6"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                              />
                            </svg>
                          </span>
                          <span
                            class="workspace-file-more"
                            role="button"
                            tabindex="0"
                            :title="gt('status.moreActions')"
                            @click.stop="
                              openWorkspaceFileContextMenu(file, $event)
                            "
                            >•••</span
                          >
                        </button>
                      </section>
                      <button
                        type="button"
                        class="workspace-staging-resizer"
                        aria-label="调整已暂存与未暂存文件区域高度"
                        @mousedown="startResizeWorkspaceStaging"
                      ></button>
                      <section class="workspace-staging-section unstaged">
                        <label class="workspace-staging-section-title">
                          <input
                            type="checkbox"
                            :checked="
                              unstagedWorkspaceFileCount > 0 &&
                              unstagedWorkspaceFiles.every(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              )
                            "
                            :indeterminate.prop="
                              unstagedWorkspaceFiles.some(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              ) &&
                              !unstagedWorkspaceFiles.every(
                                (file) => selectedWorkspaceFilePaths[file.path],
                              )
                            "
                            :disabled="!unstagedWorkspaceFileCount"
                            @change="
                              setWorkspaceFileGroupSelection(
                                unstagedWorkspaceFiles,
                                ($event.target as HTMLInputElement).checked,
                              )
                            "
                          />
                          <span>{{ gt("status.unstagedFiles") }}</span>
                        </label>
                        <div
                          v-if="!filteredUnstagedWorkspaceFileCount"
                          class="workspace-staging-empty"
                        >
                          {{ gt("status.noUnstagedFiles") }}
                        </div>
                        <button
                          v-for="file in filteredUnstagedWorkspaceFiles"
                          :key="`unstaged-${file.path}`"
                          type="button"
                          class="workspace-status-file-row"
                          :class="{
                            active: selectedWorkspaceFilePath === file.path,
                          }"
                          @click="loadWorkspaceFilePatch(file.path)"
                        >
                          <input
                            type="checkbox"
                            :checked="selectedWorkspaceFilePaths[file.path]"
                            @click.stop="toggleWorkspaceFile(file.path)"
                          />
                          <span
                            class="file-badge workspace-file-change-badge"
                            :class="`type-${workspaceFileChangeType(file)}`"
                            >{{ workspaceFileChangeSign(file) }}</span
                          >
                          <span
                            class="workspace-status-file-name"
                            :title="file.path"
                            >{{ file.path }}</span
                          >
                          <small>{{ workspaceFileStatusLabel(file) }}</small>
                          <span
                            class="git-file-open-button workspace-file-open-button"
                            role="button"
                            tabindex="0"
                            :aria-label="gt('status.openFile')"
                            @click.stop="openFileOpenMenu(file.path, $event)"
                          >
                            <svg viewBox="0 0 18 18" aria-hidden="true">
                              <path
                                d="M6.4 3.2h6.4v6.4"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                              />
                              <path
                                d="M12.6 3.4 5.2 10.8"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                              />
                              <path
                                d="M4.2 5.8H3.6a1.4 1.4 0 0 0-1.4 1.4v7.2a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4v-.6"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.7"
                                stroke-linecap="round"
                              />
                            </svg>
                          </span>
                          <span
                            class="workspace-file-more"
                            role="button"
                            tabindex="0"
                            :title="gt('status.moreActions')"
                            @click.stop="
                              openWorkspaceFileContextMenu(file, $event)
                            "
                            >•••</span
                          >
                        </button>
                      </section>
                    </template>
                    <template v-else>
                      <div
                        v-if="
                          workspaceStatusFiles.length &&
                          !filteredWorkspaceStatusFiles.length
                        "
                        class="git-tree-loading inline-detail-loading"
                      >
                        {{ gt("status.noMatchingFiles") }}
                      </div>
                      <button
                        v-for="file in filteredWorkspaceStatusFiles"
                        :key="file.path"
                        type="button"
                        class="workspace-status-file-row"
                        :class="{
                          active: selectedWorkspaceFilePath === file.path,
                        }"
                        @click="loadWorkspaceFilePatch(file.path)"
                      >
                        <input
                          type="checkbox"
                          :checked="selectedWorkspaceFilePaths[file.path]"
                          @click.stop="toggleWorkspaceFile(file.path)"
                        />
                        <span
                          class="file-badge workspace-file-change-badge"
                          :class="`type-${workspaceFileChangeType(file)}`"
                          >{{ workspaceFileChangeSign(file) }}</span
                        >
                        <span
                          class="workspace-status-file-name"
                          :title="file.path"
                          >{{ file.path }}</span
                        >
                        <small>{{ workspaceFileStatusLabel(file) }}</small>
                        <span
                          class="git-file-open-button workspace-file-open-button"
                          role="button"
                          tabindex="0"
                          :aria-label="gt('status.openFile')"
                          @click.stop="openFileOpenMenu(file.path, $event)"
                        >
                          <svg viewBox="0 0 18 18" aria-hidden="true">
                            <path
                              d="M6.4 3.2h6.4v6.4"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            />
                            <path
                              d="M12.6 3.4 5.2 10.8"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                            />
                            <path
                              d="M4.2 5.8H3.6a1.4 1.4 0 0 0-1.4 1.4v7.2a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4v-.6"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                            />
                          </svg>
                        </span>
                        <span
                          class="workspace-file-more"
                          role="button"
                          tabindex="0"
                          :title="gt('status.moreActions')"
                          @click.stop="
                            openWorkspaceFileContextMenu(file, $event)
                          "
                          >•••</span
                        >
                      </button>
                    </template>
                  </div>
                </aside>
                <button
                  type="button"
                  class="workspace-status-resizer"
                  :aria-label="gt('resizingFileDiff')"
                  @mousedown="startResizeWorkspaceStatus"
                ></button>
                <section class="workspace-status-diff-pane">
                  <header
                    :class="{ conflict: selectedWorkspaceFileIsConflict }"
                  >
                    <strong>{{
                      selectedWorkspaceFile?.path || gt("status.noFileSelected")
                    }}</strong>
                    <span v-if="workspacePatchLoading" class="workspace-status-loading">{{
                      gt("table.loading")
                    }}</span>
                  </header>
                  <div
                    v-if="workspacePatchLoading"
                    class="git-tree-loading inline-detail-loading"
                  >
                    {{ gt("status.loadingDiff") }}
                  </div>
                  <div
                    v-else-if="workspacePatch"
                    class="diff-code"
                    role="region"
                    :aria-label="gt('status.diffAria')"
                  >
                    <div
                      class="diff-code-lines"
                      :style="{
                        '--diff-gutter-width': diffGutterColumnWidth(workspacePatchLines),
                        '--diff-gutter-left': diffGutterStickyLeft(workspacePatchLines),
                      }"
                    >
                      <div
                        v-for="line in workspacePatchLines"
                        :key="line.key"
                        class="diff-line"
                        :class="`diff-line-${line.type}`"
                        @contextmenu="
                          openDiffContextMenuAtLine(
                            selectedWorkspaceFile?.path || '',
                            line,
                            $event,
                          )
                        "
                      >
                        <span class="diff-line-no old">{{
                          line.oldLineNumber
                        }}</span>
                        <span class="diff-line-no new">{{
                          line.newLineNumber
                        }}</span>
                        <span class="diff-marker">{{ line.marker }}</span>
                        <code
                          :class="{ 'diff-hunk-code': line.type === 'hunk' }"
                        >
                          <span>{{ line.displayContent || " " }}</span>
                          <button
                            v-if="line.type === 'hunk' && line.hunkPatch"
                            type="button"
                            class="workspace-hunk-discard-button"
                            :disabled="Boolean(workspaceHunkActionLoading)"
                            @click.stop="
                              openWorkspaceHunkDiscardConfirmDialog(
                                line.hunkPatch,
                                line.hunkKey,
                              )
                            "
                          >
                            {{
                              workspaceHunkActionLoading === line.hunkKey
                                ? gt("status.discarding")
                                : gt("status.discardHunk")
                            }}
                          </button>
                        </code>
                      </div>
                    </div>
                  </div>
                  <p
                    v-else-if="
                      selectedWorkspaceFile &&
                      workspaceFileChangeType(selectedWorkspaceFile) === 'added'
                    "
                    class="git-tree-loading"
                  >
                    {{ gt("status.emptyAddedFile") }}
                  </p>
                  <p v-else class="git-tree-loading">
                    {{ gt("status.selectFileForDiff") }}
                  </p>
                </section>
                <div class="workspace-commit-box workspace-commit-box-bottom">
                  <div class="workspace-commit-author">
                    <span class="workspace-commit-avatar">●</span>
                    <strong
                      :title="
                        workspaceCommitter?.email ||
                        workspaceCommitter?.name ||
                        ''
                      "
                      >{{ workspaceCommitterDisplay }}</strong
                    >
                    <div class="workspace-commit-ai-wrap">
                      <button
                        type="button"
                        class="workspace-commit-ai-button"
                        :disabled="
                          workspaceCommitLoading ||
                          workspaceCommitGenerating ||
                          !selectedWorkspaceFileCount
                        "
                        @click="generateWorkspaceCommitMessage"
                      >
                        {{
                          workspaceCommitGenerating
                            ? gt("commitBox.generating")
                            : gt("commitBox.aiGenerate")
                        }}
                      </button>
                      <button
                        ref="workspaceCommitAiMenuButtonRef"
                        type="button"
                        class="workspace-commit-ai-more-button"
                        :class="{ open: workspaceCommitAiMenuOpen }"
                        :disabled="
                          workspaceCommitLoading || workspaceCommitGenerating
                        "
                        :aria-label="gt('commitBox.aiSettings')"
                        :title="gt('commitBox.aiSettings')"
                        @click.stop="toggleWorkspaceCommitAiMenu"
                      >
                        <svg
                          viewBox="0 0 20 20"
                          aria-hidden="true"
                          class="workspace-commit-ai-settings-icon"
                        >
                          <path
                            d="M10 6.85A3.15 3.15 0 1 0 10 13.15 3.15 3.15 0 0 0 10 6.85Z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.65"
                          />
                          <path
                            d="M10 2.6v2M10 15.4v2M4.77 4.77l1.41 1.41M13.82 13.82l1.41 1.41M2.6 10h2M15.4 10h2M4.77 15.23l1.41-1.41M13.82 6.18l1.41-1.41"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.65"
                            stroke-linecap="round"
                          />
                        </svg>
                      </button>
                      <div
                        v-if="workspaceCommitAiMenuOpen"
                        ref="workspaceCommitAiMenuRef"
                        class="workspace-commit-ai-menu"
                        @click.stop
                      >
                        <section class="workspace-commit-ai-menu-section">
                          <div class="workspace-commit-ai-menu-head">
                            <span class="workspace-commit-ai-menu-title">{{
                              gt("commitBox.prefix")
                            }}</span>
                            <span class="workspace-commit-ai-menu-current">{{
                              workspaceCommitPrefixLabel
                            }}</span>
                          </div>
                          <div
                            class="workspace-commit-ai-option-grid prefix-grid"
                          >
                            <button
                              v-for="item in workspaceCommitPrefixOptions"
                              :key="item.value"
                              type="button"
                              class="workspace-commit-ai-option"
                              :class="{
                                active: workspaceCommitPrefix === item.value,
                              }"
                              @click="selectWorkspaceCommitPrefix(item.value)"
                            >
                              <span class="workspace-commit-ai-option-check">{{
                                workspaceCommitPrefix === item.value ? "✓" : ""
                              }}</span>
                              <span class="workspace-commit-ai-option-label">{{
                                item.label
                              }}</span>
                            </button>
                          </div>
                        </section>
                        <section class="workspace-commit-ai-menu-section">
                          <div class="workspace-commit-ai-menu-head">
                            <span class="workspace-commit-ai-menu-title">{{
                              gt("commitBox.language")
                            }}</span>
                            <span class="workspace-commit-ai-menu-current">{{
                              workspaceCommitLanguageLabel
                            }}</span>
                          </div>
                          <div
                            class="workspace-commit-ai-option-grid language-grid"
                          >
                            <button
                              v-for="item in workspaceCommitLanguageOptions"
                              :key="item.value"
                              type="button"
                              class="workspace-commit-ai-option"
                              :class="{
                                active: workspaceCommitLanguage === item.value,
                              }"
                              @click="selectWorkspaceCommitLanguage(item.value)"
                            >
                              <span class="workspace-commit-ai-option-check">{{
                                workspaceCommitLanguage === item.value
                                  ? "✓"
                                  : ""
                              }}</span>
                              <span class="workspace-commit-ai-option-label">{{
                                workspaceCommitLanguageOptionLabel(item.value)
                              }}</span>
                            </button>
                          </div>
                        </section>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="workspace-commit-options-button"
                      :disabled="
                        workspaceCommitLoading || workspaceCommitGenerating
                      "
                      @click="
                        workspaceCommitOptionsOpen = !workspaceCommitOptionsOpen
                      "
                    >
                      {{ gt("commitBox.settings") }}
                    </button>
                  </div>
                  <textarea
                    v-model="workspaceCommitMessage"
                    :placeholder="gt('commitBox.messagePlaceholder')"
                    :disabled="
                      workspaceCommitLoading || workspaceCommitGenerating
                    "
                    @focus="injectConflictCommitMessage"
                  ></textarea>
                  <div
                    class="workspace-commit-options"
                    :class="{ open: workspaceCommitOptionsOpen }"
                  >
                    <label>
                      <input
                        v-model="workspaceCommitShouldPush"
                        type="checkbox"
                      />
                      {{
                        gt("commitBox.pushNow", {
                          branch:
                            data?.currentBranch ||
                            selectedBranchName ||
                            gt("commitBox.currentBranch"),
                        })
                      }}
                    </label>
                    <label>
                      <input v-model="workspaceCommitAmend" type="checkbox" />
                      {{ gt("commitBox.amend") }}
                    </label>
                    <label>
                      <input
                        v-model="workspaceCommitBypassHooks"
                        type="checkbox"
                      />
                      {{ gt("commitBox.bypassHooks") }}
                    </label>
                  </div>
                  <pre
                    v-if="workspaceCommitMessageText"
                    class="workspace-commit-message"
                    >{{ workspaceCommitMessageText }}</pre
                  >
                  <footer>
                    <span>{{
                      gt("commitBox.filesWillCommit", {
                        count: selectedWorkspaceFileCount,
                      })
                    }}</span>
                    <button
                      type="button"
                      @click="cancelWorkspaceCommit"
                      :disabled="
                        workspaceCommitLoading || workspaceCommitGenerating
                      "
                    >
                      {{ gt("dialogs.cancel") }}
                    </button>
                    <button
                      type="button"
                      class="primary"
                      :disabled="
                        workspaceCommitLoading ||
                        workspaceCommitGenerating ||
                        !selectedWorkspaceFileCount
                      "
                      @click="confirmWorkspaceCommit"
                    >
                      {{
                        workspaceCommitLoading
                          ? gt("commitBox.committing")
                          : gt("actions.commit")
                      }}
                    </button>
                  </footer>
                </div>
              </div>
              <div
                v-else-if="activeWorkspaceTab === 'search'"
                class="git-tree-search-panel"
              >
                <header class="git-tree-search-header">
                  <div class="git-tree-search-input-wrap">
                    <span class="git-tree-search-icon">⌕</span>
                    <input
                      v-model="gitTreeSearchQuery"
                      type="search"
                      placeholder="输入要搜索的内容"
                      @keydown.enter="runGitTreeSearch"
                    />
                  </div>
                  <button
                    type="button"
                    class="git-tree-search-run"
                    :disabled="gitTreeSearchLoading"
                    @click="runGitTreeSearch"
                  >
                    {{ gitTreeSearchLoading ? "搜索中…" : "搜索" }}
                  </button>
                </header>
                <div class="git-tree-search-filters">
                  <label>
                    <span>搜索条件</span>
                    <select v-model="gitTreeSearchField">
                      <option value="message">提交信息</option>
                      <option value="sha">提交 SHA</option>
                      <option value="branch">分支</option>
                      <option value="path">文件变更</option>
                      <option value="content">代码内容</option>
                      <option value="author">用户</option>
                    </select>
                  </label>
                  <label>
                    <span>远端范围</span>
                    <select v-model="gitTreeSearchRemoteScope">
                      <option
                        v-for="branch in gitTreeSearchScopeBranches"
                        :key="branch.value"
                        :value="branch.value"
                      >
                        {{ branch.label }}
                      </option>
                    </select>
                  </label>
                  <label>
                    <span>从</span>
                    <input v-model="gitTreeSearchDateFrom" type="date" />
                  </label>
                  <label>
                    <span>至</span>
                    <input v-model="gitTreeSearchDateTo" type="date" />
                  </label>
                  <button
                    type="button"
                    class="git-tree-search-clear"
                    :disabled="gitTreeSearchLoading"
                    @click="
                      gitTreeSearchQuery = '';
                      gitTreeSearchField = 'message';
                      gitTreeSearchRemoteScope = 'remote-all';
                      gitTreeSearchDateFrom = '';
                      gitTreeSearchDateTo = '';
                      gitTreeSearchResults = [];
                      selectedSearchCommitHash = '';
                      selectedSearchFilePath = '';
                      searchSelectedCommitFiles = [];
                      searchSelectedFilePatch = '';
                      gitTreeSearchMessage = '已清空搜索条件';
                    "
                  >
                    清空
                  </button>
                </div>
                <div
                  v-if="gitTreeSearchMessage"
                  class="git-tree-search-message"
                >
                  {{ gitTreeSearchMessage }}
                </div>
                <div
                  ref="gitTreeSearchSplitRef"
                  class="git-tree-search-body"
                  :class="{
                    resizing:
                      isResizingGitTreeSearchResult ||
                      isResizingGitTreeSearchFile,
                  }"
                  :style="{
                    '--search-result-width': `${gitTreeSearchResultWidth}px`,
                    '--search-file-width': `${gitTreeSearchFileWidth}px`,
                    gridTemplateColumns: `${gitTreeSearchResultWidth}px 7px ${gitTreeSearchFileWidth}px 7px minmax(500px, 1fr)`,
                  }"
                >
                  <section class="git-tree-search-result-pane">
                    <div class="git-tree-search-table-head">
                      <span>提交 SHA</span>
                      <span>作者</span>
                      <span>日期</span>
                    </div>
                    <div class="git-tree-search-result-list">
                      <button
                        v-for="result in gitTreeSearchResults"
                        :key="result.hash"
                        type="button"
                        class="git-tree-search-row"
                        :class="{
                          active: selectedSearchCommitHash === result.hash,
                        }"
                        @click="selectGitTreeSearchResult(result)"
                        @contextmenu="
                          openGitTreeSearchCommitContextMenu(result, $event)
                        "
                      >
                        <span class="git-tree-search-desc">
                          {{ result.subject }}
                        </span>
                        <span class="git-tree-search-hash">{{
                          result.shortHash
                        }}</span>
                        <span
                          class="git-tree-search-author"
                          :title="result.author"
                          >{{ shortAuthor(result.author) }}</span
                        >
                        <span class="git-tree-search-date">{{
                          result.date
                        }}</span>
                      </button>
                      <div
                        v-if="gitTreeSearchLoading"
                        class="git-tree-loading inline-detail-loading"
                      >
                        正在扫描远端提交…
                      </div>
                      <div
                        v-else-if="!gitTreeSearchResults.length"
                        class="git-tree-loading inline-detail-loading"
                      >
                        输入关键词并点击搜索，可直接定位远端 commit、paths
                        和内容
                      </div>
                    </div>
                  </section>
                  <button
                    type="button"
                    class="git-tree-search-resizer search-result-resizer"
                    :aria-label="'调整搜索结果宽度'"
                    @mousedown="startResizeGitTreeSearchResult"
                  ></button>
                  <aside class="git-tree-search-file-pane">
                    <header>
                      <strong>Paths</strong>
                      <span>{{ searchSelectedCommitFiles.length }} 个文件</span>
                    </header>
                    <div class="git-tree-search-file-list">
                      <button
                        v-for="file in searchSelectedCommitFiles"
                        :key="file.filePath"
                        type="button"
                        :class="{
                          active: selectedSearchFilePath === file.filePath,
                        }"
                        @click="loadGitTreeSearchFilePatch(file.filePath)"
                      >
                        <span
                          class="git-file-change-icon"
                          :class="`type-${fileChangeType(file)}`"
                          >{{ fileChangeIcon(file) }}</span
                        >
                        <span class="git-file-path" :title="file.filePath">{{
                          file.filePath
                        }}</span>
                        <span class="file-badge">{{
                          fileChangeSign(file)
                        }}</span>
                      </button>
                      <div
                        v-if="
                          !searchSelectedCommitFiles.length &&
                          !searchDetailLoading
                        "
                        class="git-tree-loading inline-detail-loading"
                      >
                        选择搜索结果后显示对应 paths
                      </div>
                    </div>
                  </aside>
                  <button
                    type="button"
                    class="git-tree-search-resizer search-file-resizer"
                    :aria-label="'调整路径宽度'"
                    @mousedown="startResizeGitTreeSearchFile"
                  ></button>
                  <section class="git-tree-search-diff-pane">
                    <header>
                      <strong :title="selectedSearchFile?.filePath || ''">{{
                        selectedSearchFile?.filePath || "内容预览"
                      }}</strong>
                      <span>{{ searchDetailLoading ? "加载中…" : "" }}</span>
                    </header>
                    <div
                      v-if="searchDetailLoading"
                      class="git-tree-loading inline-detail-loading"
                    >
                      正在加载内容…
                    </div>
                    <div
                      v-else-if="searchSelectedFilePatch"
                      class="diff-code"
                      role="region"
                      aria-label="搜索结果内容差异"
                    >
                      <div
                        class="diff-code-lines"
                        :style="{
                          '--diff-gutter-width': diffGutterColumnWidth(searchSelectedPatchLines),
                          '--diff-gutter-left': diffGutterStickyLeft(searchSelectedPatchLines),
                        }"
                      >
                        <div
                          v-for="line in searchSelectedPatchLines"
                          :key="line.key"
                          class="diff-line"
                          :class="`diff-line-${line.type}`"
                        >
                          <span class="diff-line-no old">{{
                            line.oldLineNumber
                          }}</span>
                          <span class="diff-line-no new">{{
                            line.newLineNumber
                          }}</span>
                          <span class="diff-marker">{{ line.marker }}</span>
                          <code>{{ line.displayContent || " " }}</code>
                        </div>
                      </div>
                    </div>
                    <p v-else class="git-tree-loading">
                      选择 path 后显示对应内容
                    </p>
                  </section>
                </div>
              </div>
              <div
                v-else-if="activeWorkspaceTab === 'stash'"
                class="stash-detail-panel"
              >
                <header>
                  <strong>{{
                    selectedStash?.subject || gt("stash.noSelection")
                  }}</strong>
                  <span>{{
                    detailLoading
                      ? gt("table.loading")
                      : selectedStash?.ref || ""
                  }}</span>
                </header>
                <div
                  v-if="detailLoading"
                  class="git-tree-loading inline-detail-loading"
                >
                  {{ gt("stash.loadingDetail") }}
                </div>
                <div
                  v-else-if="selectedStashPatch"
                  class="stash-diff-modules"
                  role="region"
                  :aria-label="gt('stash.diffAria')"
                >
                  <pre v-if="selectedStashStatText" class="stash-stat-block">{{
                    selectedStashStatText
                  }}</pre>
                  <section
                    v-for="section in selectedStashFileDiffSections"
                    :key="section.key"
                    class="stash-file-module"
                  >
                    <header class="stash-file-module-header">
                      <span class="file-badge">…</span>
                      <strong>{{ section.filePath }}</strong>
                    </header>
                    <div class="diff-code stash-file-diff-code">
                      <div
                        v-if="section.lines.length"
                        class="diff-code-lines"
                        :style="{
                          '--diff-gutter-width': section.gutterWidth,
                          '--diff-gutter-left': section.gutterWidth,
                        }"
                      >
                        <div
                          v-for="line in section.lines"
                          :key="line.key"
                          class="diff-line"
                          :class="`diff-line-${line.type}`"
                        >
                          <span class="diff-line-no old">{{
                            line.oldLineNumber
                          }}</span>
                          <span class="diff-line-no new">{{
                            line.newLineNumber
                          }}</span>
                          <span class="diff-marker">{{ line.marker }}</span>
                          <code>{{ line.displayContent || " " }}</code>
                        </div>
                      </div>
                      <pre v-else class="stash-raw-patch">{{
                        section.patch
                      }}</pre>
                    </div>
                  </section>
                </div>
                <p v-else class="git-tree-loading">
                  {{ gt("stash.selectForDetail") }}
                </p>
              </div>
              <div v-else class="git-log-table-wrap">
                <div
                  ref="gitLogTableRef"
                  class="git-log-table"
                  :style="{
                    '--graph-width': `${effectiveLogGraphWidth}px`,
                    '--log-desc-width': `${effectiveLogDescWidth}px`,
                    '--log-hash-width': `${logColumnWidths.hash}px`,
                    '--log-author-width': `${logColumnWidths.author}px`,
                    '--log-date-width': `${logColumnWidths.date}px`,
                  }"
                  @scroll="handleCommitLogScroll"
                >
                  <div class="git-log-head">
                    <span
                      class="log-head-resizable log-head-graph"
                      :style="{ width: `${effectiveLogGraphWidth}px` }"
                    >
                      <span>{{ gt("table.graph") }}</span>
                      <button
                        type="button"
                        class="log-col-resizer"
                        :aria-label="gt('table.resizeGraphColumn')"
                        @pointerdown="startResizeLogColumn('graph', $event)"
                      ></button>
                    </span>
                    <span
                      class="log-head-resizable log-head-desc"
                      :style="{ width: `${effectiveLogDescWidth}px` }"
                    >
                      <button
                        type="button"
                        class="log-col-resizer log-col-resizer-left"
                        :aria-label="gt('table.resizeGraphColumn')"
                        @pointerdown="startResizeLogColumn('graph', $event)"
                      ></button>
                      <span>{{ gt("table.description") }}</span>
                      <button
                        type="button"
                        class="log-col-resizer"
                        :aria-label="gt('table.resizeDescriptionColumn')"
                        @pointerdown="startResizeLogColumn('desc', $event)"
                      ></button>
                    </span>
                    <span
                      class="log-head-resizable log-head-hash"
                      :style="{ width: `${logColumnWidths.hash}px` }"
                    >
                      <span>{{ gt("table.commit") }}</span>
                      <button
                        type="button"
                        class="log-col-resizer"
                        :aria-label="gt('table.resizeCommitColumn')"
                        @pointerdown="startResizeLogColumn('hash', $event)"
                      ></button>
                    </span>
                    <span
                      class="log-head-resizable log-head-author"
                      :style="{ width: `${logColumnWidths.author}px` }"
                    >
                      <span>{{ gt("table.author") }}</span>
                      <button
                        type="button"
                        class="log-col-resizer"
                        :aria-label="gt('table.resizeAuthorColumn')"
                        @pointerdown="startResizeLogColumn('author', $event)"
                      ></button>
                    </span>
                    <span
                      class="log-head-resizable log-head-date"
                      :style="{ minWidth: `${logColumnWidths.date}px` }"
                    >
                      <span>{{ gt("table.date") }}</span>
                      <!-- <button
                    type="button"
                    class="log-col-resizer"
                    aria-label="拖拽调整日期列宽度"
                    @pointerdown="startResizeLogColumn('date', $event)"
                  ></button> -->
                    </span>
                  </div>
                  <div
                    class="git-log-body"
                    :style="{
                      '--graph-width': `${effectiveLogGraphWidth}px`,
                      height: `${gitLogVirtualBodyHeight}px`,
                    }"
                  >
                    <template v-if="graphRows?.length">
                      <svg
                        class="graph-layer"
                        :style="{ top: `${gitLogVirtualGraphTop}px` }"
                        :width="graphLayout.width"
                        :height="gitLogVirtualTotalHeight"
                        :viewBox="`0 0 ${graphLayout.width} ${gitLogVirtualTotalHeight}`"
                        aria-hidden="true"
                      >
                        <template
                          v-for="path in visibleGraphPaths"
                          :key="path.key"
                        >
                          <path
                            class="graph-path"
                            :d="path.d"
                            :style="{ stroke: path.color }"
                          />
                        </template>
                        <template
                          v-for="node in visibleGraphNodes"
                          :key="node.key"
                        >
                          <circle
                            v-if="node.isHead"
                            class="graph-head-ripple"
                            :cx="node.x"
                            :cy="node.y"
                            :r="node.r + 2"
                            :stroke="node.color"
                          />
                          <circle
                            v-if="node.isHead"
                            class="graph-head-ring"
                            :cx="node.x"
                            :cy="node.y"
                            :r="node.r + 4"
                            :stroke="node.color"
                          />
                          <circle
                            class="graph-node"
                            :class="{ head: node.isHead, merge: node.isMerge }"
                            :cx="node.x"
                            :cy="node.y"
                            :r="node.r"
                            :fill="node.fill"
                            :stroke="node.color"
                          />
                        </template>
                      </svg>
                      <div
                        class="git-log-virtual-window"
                        :style="{
                          transform: `translateY(${gitLogVirtualOffsetY}px)`,
                        }"
                      >
                        <button
                          v-for="(commit, visibleIndex) in visibleGraphRows"
                          :key="
                            commit.hash ||
                            `graph-${gitLogVirtualVisibleRange.start + visibleIndex}`
                          "
                          type="button"
                          class="git-log-row"
                          :data-commit-hash="commit.hash"
                          :class="{
                            active: selectedCommitHash === commit.hash,
                            'graph-only': commit.isGraphLine,
                            'flash-anchor': commitLogFlashHash === commit.hash,
                            'commit-marked': Boolean(markColorOf(commit.hash)),
                          }"
                          :style="
                            markColorOf(commit.hash)
                              ? { '--commit-mark-color': markColorOf(commit.hash) }
                              : undefined
                          "
                          :disabled="commit.isGraphLine"
                          :ref="
                            (el) => {
                              if (commit.hash) {
                                commitRowRefs[commit.hash] =
                                  el as HTMLElement | null;
                              }
                            }
                          "
                          @click="selectCommit(commit)"
                          @contextmenu="
                            openGitLogCommitContextMenu(commit, $event)
                          "
                        >
                          <span class="graph-lines" aria-hidden="true">
                            <span
                              v-if="commit.isGraphLine"
                              class="graph-text"
                              >{{ commit.graph }}</span
                            >
                          </span>
                          <span
                            class="desc"
                            :style="{ width: `${effectiveLogDescWidth}px` }"
                          >
                            <span
                              v-if="markColorOf(commit.hash)"
                              class="commit-mark-dot"
                              :style="{ background: markColorOf(commit.hash) }"
                              :title="`标记 ${commit.shortHash}`"
                            ></span>
                            <em
                              v-for="ref in normalizeRefs(commit.refs)"
                              :key="`${commit.hash}-${ref}`"
                            >
                              {{ ref }}
                            </em>
                            {{ commit.subject }}
                          </span>
                          <span
                            class="hash"
                            :style="{ width: `${logColumnWidths.hash}px` }"
                            >{{ commit.shortHash }}</span
                          >
                          <span
                            class="author"
                            :style="{ width: `${logColumnWidths.author}px` }"
                            :title="commit.author"
                            >{{ shortAuthor(commit.author) }}</span
                          >
                          <span
                            class="date"
                            :style="{ minWidth: `${logColumnWidths.date}px` }"
                            >{{ commit.date }}</span
                          >
                        </button>
                      </div>
                    </template>
                    <template v-else>
                      <!-- <div class="git-tree-loading inline-detail-loading">
                        {{ gt("table.loadingHistory") }}
                      </div> -->
                    </template>
                    <div
                      v-if="graphRows?.length"
                      ref="commitLogBottomSentinelRef"
                      class="git-log-load-more-sentinel"
                      :style="{
                        top: `${gitLogVirtualGraphTop + gitLogVirtualTotalHeight}px`,
                      }"
                    ></div>
                    <div
                      v-if="
                        graphRows?.length &&
                        commitLogHasMore &&
                        commitLogLoadingMore
                      "
                      class="git-log-load-more"
                      :style="{
                        top: `${gitLogVirtualGraphTop + gitLogVirtualTotalHeight}px`,
                      }"
                    >
                      {{ gt("table.loadMore") }}
                    </div>
                  </div>
                  <div
                    v-if="commitLogLoadingMore && !commitLogLoadingContent"
                    class="git-log-loading-more-overlay"
                    role="status"
                    aria-live="polite"
                    aria-busy="true"
                  >
                    <div class="git-log-loading-more-card">
                      <div
                        class="git-tree-loading-spinner git-log-loading-more-spinner"
                        aria-hidden="true"
                      ></div>
                      <span>{{ gt("table.loadingHistory") }}</span>
                    </div>
                  </div>
                  <div
                    v-if="commitLogLoadingContent"
                    class="git-log-loading-more-overlay"
                    role="status"
                    aria-live="polite"
                    aria-busy="true"
                  >
                    <div class="git-log-loading-more-card">
                      <div
                        class="git-tree-loading-spinner git-log-loading-more-spinner"
                        aria-hidden="true"
                      ></div>
                      <span>{{ gt("table.loading") }}</span>
                    </div>
                  </div>
                </div>
                <div
                  v-if="graphRows?.length"
                  class="git-log-jump-selected-wrap"
                >
                  <button
                    type="button"
                    class="git-log-jump-selected-button"
                    :disabled="!selectedCommitHash"
                    :aria-label="gt('table.jumpSelected')"
                    @click="() => jumpToSelectedVersion()"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                      class="git-log-jump-selected-icon"
                    >
                      <path
                        d="M12 4v13"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                      />
                      <path
                        d="m7.5 12.5 4.5 4.5 4.5-4.5"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M5 20h14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                      />
                    </svg>
                  </button>
                  <span class="git-log-jump-tooltip" role="tooltip">
                    {{ gt("table.jumpSelected") }}
                  </span>
                </div>
              </div>

              <button
                v-if="activeWorkspaceTab === 'history'"
                type="button"
                class="git-detail-resizer"
                :aria-label="gt('resizingLogDetail')"
                @mousedown="startResizeDetail"
              ></button>

              <div
                v-if="activeWorkspaceTab === 'history'"
                ref="detailSplitRef"
                class="git-detail-split"
                :class="{ resizing: isResizingDetailFile }"
                :style="{
                  height: `${detailHeight}px`,
                  '--detail-file-width': `${detailFileWidth}px`,
                }"
              >
                <aside class="git-file-list">
                  <div class="git-file-toolbar">
                    <span>{{ gt("files.changedList") }}</span>
                  </div>
                  <div class="git-file-list-scroll">
                    <template v-if="selectedFilesShow">
                      <button
                        v-for="file in selectedFiles"
                        :key="file.filePath"
                        type="button"
                        :class="{
                          active: selectedFile?.filePath === file.filePath,
                        }"
                        @click="selectFile(file.filePath)"
                      >
                        <span
                          class="git-file-change-icon"
                          :class="`type-${fileChangeType(file)}`"
                          :title="fileChangeLabel(file)"
                          aria-hidden="true"
                          >{{ fileChangeIcon(file) }}</span
                        >
                        <span class="git-file-path" :title="file.filePath">{{
                          file.filePath
                        }}</span>
                        <span class="file-badge">{{
                          fileChangeSign(file)
                        }}</span>
                        <span
                          class="git-file-open-button"
                          role="button"
                          tabindex="0"
                          :aria-label="gt('status.openFile')"
                          @click.stop="openFileOpenMenu(file.filePath, $event)"
                        >
                          <svg viewBox="0 0 18 18" aria-hidden="true">
                            <path
                              d="M6.4 3.2h6.4v6.4"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            />
                            <path
                              d="M12.6 3.4 5.2 10.8"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                            />
                            <path
                              d="M4.2 5.8H3.6a1.4 1.4 0 0 0-1.4 1.4v7.2a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4v-.6"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="1.7"
                              stroke-linecap="round"
                            />
                          </svg>
                        </span>
                      </button>
                    </template>
                    <template v-else>
                      <div class="git-tree-loading inline-detail-loading">
                        {{ gt("files.loadingChangedFiles") }}
                      </div>
                    </template>
                  </div>
                  <div
                    v-if="selectedCommit"
                    class="git-commit-card"
                    :class="{ collapsed: !commitCardExpanded }"
                  >
                    <template v-if="selectedFilesShow">
                      <div class="git-commit-card-head">
                        <h3>{{ selectedCommit.subject }}</h3>
                        <button
                          type="button"
                          class="commit-card-toggle"
                          :class="{ expanded: !commitCardExpanded }"
                          :aria-expanded="commitCardExpanded"
                          :aria-label="
                            commitCardExpanded
                              ? gt('commitCard.collapse')
                              : gt('commitCard.expand')
                          "
                          :title="
                            commitCardExpanded
                              ? gt('commitCard.collapseTitle')
                              : gt('commitCard.expandTitle')
                          "
                          @click="commitCardExpanded = !commitCardExpanded"
                        >
                          <svg
                            viewBox="0 0 20 20"
                            aria-hidden="true"
                            class="commit-card-toggle-icon"
                          >
                            <path
                              d="M5.25 7.75 10 12.5l4.75-4.75"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                            />
                          </svg>
                        </button>
                      </div>
                      <div
                        class="git-commit-card-body-wrap"
                        :class="{ expanded: commitCardExpanded }"
                      >
                        <div class="git-commit-card-body">
                          <p>
                            <b>{{ gt("commitCard.commit") }}</b
                            >{{ selectedCommit.hash }} ({{
                              selectedCommit.shortHash
                            }})
                          </p>
                          <p>
                            <b>{{ gt("commitCard.parent") }}</b
                            >{{
                              selectedCommit?.parents
                                ? selectedCommit.parents
                                    .map((item) => item.substring(0, 7))
                                    .join(", ")
                                : gt("commitCard.none")
                            }}
                          </p>
                          <p>
                            <b>{{ gt("commitCard.author") }}</b
                            >{{ selectedCommit.author }}
                          </p>
                          <p>
                            <b>{{ gt("commitCard.date") }}</b
                            >{{ selectedCommit.date }}
                          </p>
                          <p>
                            <b>{{ gt("commitCard.tags") }}</b
                            >{{
                              normalizeRefs(selectedCommit.refs).join(", ") ||
                              gt("commitCard.none")
                            }}
                          </p>
                        </div>
                      </div>
                    </template>
                    <template v-else>
                      <div class="git-tree-loading">
                        {{ gt("files.loadingCommitInfo") }}
                      </div>
                    </template>
                  </div>
                </aside>
                <button
                  type="button"
                  class="git-detail-file-resizer"
                  :aria-label="gt('resizingFileDiff')"
                  @mousedown="startResizeDetailFile"
                ></button>
                <section class="git-diff-view">
                  <header>
                    <strong
                      v-show="selectedFilePathShow"
                      :title="selectedFile?.filePath || ''"
                      >{{
                        selectedFile?.filePath || gt("files.noFileSelected")
                      }}</strong
                    >
                    <span>{{ detailLoading ? gt("table.loading") : "" }}</span>
                  </header>
                  <div
                    v-if="detailLoading"
                    class="git-tree-loading inline-detail-loading"
                  >
                    {{ gt("files.loadingCommitDetail") }}
                  </div>
                  <div
                    v-else-if="selectedPatch"
                    class="diff-code"
                    role="region"
                    :aria-label="gt('files.diffAria')"
                  >
                    <div
                      class="diff-code-lines"
                      :style="{
                        '--diff-gutter-width': diffGutterColumnWidth(selectedPatchLines),
                        '--diff-gutter-left': diffGutterStickyLeft(selectedPatchLines),
                      }"
                    >
                      <div
                        v-for="line in selectedPatchLines"
                        :key="line.key"
                        class="diff-line"
                        :class="`diff-line-${line.type}`"
                        @contextmenu="
                          openDiffContextMenuAtLine(
                            selectedFile?.filePath || '',
                            line,
                            $event,
                          )
                        "
                      >
                        <span class="diff-line-no old">{{
                          line.oldLineNumber
                        }}</span>
                        <span class="diff-line-no new">{{
                          line.newLineNumber
                        }}</span>
                        <span class="diff-marker">{{ line.marker }}</span>
                        <code>{{ line.displayContent || " " }}</code>
                      </div>
                    </div>
                  </div>
                  <p v-else class="git-tree-loading">
                    {{ gt("files.noPreviewDiff") }}
                  </p>
                </section>
              </div>
            </template>
          </section>
        </div>

        <Transition name="modal-fade">
          <div
            v-if="branchSwitching"
            class="git-tree-branch-switch-loading"
            role="status"
            aria-live="polite"
            aria-busy="true"
          >
            <div class="git-tree-branch-switch-loading-card">
              <button
                type="button"
                class="git-tree-branch-switch-close-icon"
                :aria-label="gt('dialogs.close')"
                :title="gt('dialogs.close')"
                @click="closeBranchSwitching"
              >
                ×
              </button>
              <div class="git-tree-loading-spinner" aria-hidden="true"></div>
              <strong>{{ gt("dialogs.switchingBranch") }}</strong>
              <p>
                {{
                  gt("dialogs.switchingBranchDesc", {
                    branch: branchSwitchingName || gt("dialogs.targetBranch"),
                  })
                }}
              </p>
            </div>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="fetchGitTreeDialog.visible"
            class="git-tree-fetch-loading-overlay"
            role="status"
            aria-live="polite"
            @click.self="
              fetchGitTreeDialog.status === 'error' && closeFetchGitTreeDialog()
            "
          >
            <div
              class="git-tree-fetch-loading-card"
              :class="`status-${fetchGitTreeDialog.status}`"
            >
              <button
                type="button"
                class="git-tree-fetch-icon-close-button"
                :aria-label="gt('dialogs.close')"
                :title="gt('dialogs.close')"
                @click="closeFetchGitTreeDialog"
              >
                ×
              </button>
              <div
                v-if="fetchGitTreeDialog.status === 'loading'"
                class="git-tree-loading-spinner"
                aria-hidden="true"
              ></div>
              <div
                v-else-if="fetchGitTreeDialog.status === 'success'"
                class="git-tree-fetch-success-icon"
                aria-hidden="true"
              >
                ✓
              </div>
              <div v-else class="git-tree-fetch-error-icon" aria-hidden="true">
                !
              </div>
              <strong>{{ fetchGitTreeDialog.title }}</strong>
              <p>{{ fetchGitTreeDialog.message }}</p>
              <button
                v-if="fetchGitTreeDialog.status === 'error'"
                type="button"
                class="git-tree-fetch-close-button"
                @click="closeFetchGitTreeDialog"
              >
                {{ gt("dialogs.close") }}
              </button>
            </div>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="pullGitTreeDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closePullGitTreeDialogAndAbort"
          >
            <section
              class="git-tree-operation-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.pullTitle')"
            >
              <div class="operation-modal-head">
                <h3>{{ gt("dialogs.pullTitle") }}</h3>
                <!-- 关闭：既关闭弹窗，也结束仍在进行的拉取任务 -->
                <button
                  type="button"
                  class="operation-modal-close-button"
                  :aria-label="gt('dialogs.close')"
                  :title="
                    pullGitTreeDialogLoading
                      ? gt('dialogs.closePullAndAbort')
                      : gt('dialogs.close')
                  "
                  @click="closePullGitTreeDialogAndAbort"
                >
                  ×
                </button>
              </div>
              <div class="operation-field searchable-select-field">
                <span>{{ gt("dialogs.pullFromRemote") }}</span>
                <div
                  ref="pullRemoteSelectRef"
                  class="searchable-select"
                  :class="{
                    open: pullRemoteMenuOpen,
                    disabled: pullGitTreeDialogLoading,
                  }"
                >
                  <button
                    type="button"
                    class="searchable-select-trigger"
                    :disabled="pullGitTreeDialogLoading"
                    :aria-haspopup="'listbox'"
                    :aria-expanded="pullRemoteMenuOpen"
                    @click.stop="togglePullRemoteMenu"
                  >
                    <span class="searchable-select-trigger-text">{{
                      pullGitTreeDialog.remote
                    }}</span>
                    <svg
                      viewBox="0 0 20 20"
                      aria-hidden="true"
                      class="searchable-select-trigger-icon"
                    >
                      <path
                        d="M6 8.5 10 12.5l4-4"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.9"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                  <Transition name="select-popover">
                    <div
                      v-if="pullRemoteMenuOpen"
                      class="searchable-select-popover"
                      role="listbox"
                      @click.stop
                    >
                      <div class="searchable-select-list">
                        <button
                          type="button"
                          class="searchable-select-option"
                          :class="{
                            active: pullGitTreeDialog.remote === 'origin',
                          }"
                          role="option"
                          :aria-selected="pullGitTreeDialog.remote === 'origin'"
                          @click="selectPullRemote('origin')"
                        >
                          <span class="searchable-select-option-main"
                            >origin</span
                          >
                          <small>origin</small>
                        </button>
                      </div>
                    </div>
                  </Transition>
                </div>
              </div>
              <input
                class="operation-url"
                type="text"
                :value="activeProject?.rootPath || ''"
                disabled
              />
              <div class="operation-field searchable-select-field">
                <span>{{ gt("dialogs.pullRemoteBranch") }}</span>
                <div
                  ref="pullRemoteBranchSelectRef"
                  class="searchable-select"
                  :class="{
                    open: pullRemoteBranchMenuOpen,
                    disabled: pullGitTreeDialogLoading,
                  }"
                >
                  <button
                    type="button"
                    class="searchable-select-trigger"
                    :disabled="pullGitTreeDialogLoading"
                    :aria-haspopup="'listbox'"
                    :aria-expanded="pullRemoteBranchMenuOpen"
                    @click.stop="
                      pullRemoteBranchMenuOpen
                        ? closePullRemoteBranchMenu()
                        : openPullRemoteBranchMenu()
                    "
                  >
                    <span class="searchable-select-trigger-text">{{
                      pullRemoteBranchSelectedLabel
                    }}</span>
                    <svg
                      viewBox="0 0 20 20"
                      aria-hidden="true"
                      class="searchable-select-trigger-icon"
                    >
                      <path
                        d="M6 8.5 10 12.5l4-4"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.9"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                  <Transition name="select-popover">
                    <div
                      v-if="pullRemoteBranchMenuOpen"
                      class="searchable-select-popover"
                      role="listbox"
                      @click.stop
                    >
                      <div class="searchable-select-search">
                        <span>⌕</span>
                        <input
                          ref="pullRemoteBranchSearchInputRef"
                          v-model="pullRemoteBranchSearch"
                          type="search"
                          :placeholder="gt('nav.branchSearchPlaceholder')"
                          @keydown.esc.stop="closePullRemoteBranchMenu"
                        />
                      </div>
                      <div class="searchable-select-list">
                        <button
                          v-for="branch in filteredPullRemoteBranchItems"
                          :key="branch"
                          type="button"
                          class="searchable-select-option"
                          :class="{
                            active: pullGitTreeDialog.remoteBranch === branch,
                          }"
                          role="option"
                          :aria-selected="
                            pullGitTreeDialog.remoteBranch === branch
                          "
                          :title="displayGitBranchName(branch)"
                          @click="selectPullRemoteBranch(branch)"
                        >
                          <span class="searchable-select-option-main">{{
                            displayGitBranchName(branch)
                          }}</span>
                          <!-- <small>{{
                            branch.startsWith("origin/") ? "origin" : branch
                          }}</small> -->
                          <small>origin</small>
                        </button>
                        <div
                          v-if="!filteredPullRemoteBranchItems.length"
                          class="searchable-select-empty"
                        >
                          {{ gt("nav.branchSearchEmpty") }}
                        </div>
                      </div>
                    </div>
                  </Transition>
                </div>
              </div>
              <div class="operation-readonly-row">
                <span>{{ gt("dialogs.pullLocalBranch") }}</span
                ><b>{{
                  pullGitTreeDialog.localBranch || gt("commitCard.none")
                }}</b>
              </div>
              <pre v-if="pullGitTreeDialog.message" class="operation-message">{{
                pullGitTreeDialog.message
              }}</pre>
              <footer>
                <button
                  type="button"
                  @click="closePullGitTreeDialog"
                  :disabled="pullGitTreeDialogLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmPullGitTree"
                  :disabled="pullGitTreeDialogLoading"
                >
                  {{
                    pullGitTreeDialogLoading
                      ? gt("messages.pulling")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Teleport to="body">
          <Transition name="select-popover">
            <section
              v-if="trackRemoteBranchDialog.visible"
              ref="trackRemoteBranchPanelRef"
              class="track-remote-branch-panel"
              :style="{
                left: `${trackRemoteBranchDialog.x}px`,
                top: `${trackRemoteBranchDialog.y}px`,
              }"
              role="dialog"
              aria-modal="false"
              :aria-label="gt('dialogs.trackRemoteBranch')"
              @click.stop
            >
              <header class="track-remote-panel-head">
                <div>
                  <strong>{{ gt("dialogs.trackRemoteBranch") }}</strong>
                  <span>{{
                    trackRemoteBranchDialog.branch || gt("commitCard.none")
                  }}</span>
                </div>
                <button
                  type="button"
                  :aria-label="gt('dialogs.close')"
                  @click="closeTrackRemoteBranchDialog"
                >
                  ×
                </button>
              </header>
              <div class="searchable-select-search track-remote-panel-search">
                <span>⌕</span>
                <input
                  ref="trackRemoteBranchSearchInputRef"
                  v-model="trackRemoteBranchSearch"
                  type="search"
                  :placeholder="gt('nav.branchSearchPlaceholder')"
                  @keydown.esc.stop="closeTrackRemoteBranchDialog"
                />
              </div>
              <div
                ref="trackRemoteBranchListRef"
                class="track-remote-panel-list"
                role="listbox"
              >
                <button
                  v-for="branch in filteredTrackRemoteBranchItems"
                  :key="branch"
                  type="button"
                  class="track-remote-panel-option"
                  :class="{ active: isCurrentTrackRemoteBranch(branch) }"
                  :data-track-remote-branch="branch"
                  role="option"
                  :aria-selected="isCurrentTrackRemoteBranch(branch)"
                  :title="branch"
                  @click="selectTrackRemoteBranch(branch)"
                >
                  <span class="track-remote-panel-check">
                    {{ isCurrentTrackRemoteBranch(branch) ? "✓" : "" }}
                  </span>
                  <span class="track-remote-panel-name">{{
                    displayGitBranchName(branch)
                  }}</span>
                  <small>{{ branch.split("/")[0] }}</small>
                </button>
                <div
                  v-if="!filteredTrackRemoteBranchItems.length"
                  class="searchable-select-empty"
                >
                  {{ gt("nav.branchSearchEmpty") }}
                </div>
              </div>
              <pre
                v-if="trackRemoteBranchDialog.message"
                class="track-remote-panel-message"
                >{{ trackRemoteBranchDialog.message }}</pre
              >
            </section>
          </Transition>
        </Teleport>

        <Transition name="modal-fade">
          <div
            v-if="pushGitTreeDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closePushGitTreeDialog"
          >
            <section
              class="git-tree-operation-modal push-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.pushTitle')"
            >
              <h3>{{ gt("dialogs.pushTitle") }}</h3>
              <label class="operation-field operation-field-inline">
                <span>{{ gt("dialogs.pushToRemote") }}</span>
                <select
                  v-model="pushGitTreeDialog.remote"
                  :disabled="pushGitTreeDialogLoading"
                >
                  <option value="origin">origin</option>
                </select>
                <input
                  class="operation-url"
                  type="text"
                  :value="activeProject?.rootPath || ''"
                  disabled
                />
              </label>
              <div class="push-branch-box">
                <b>{{ gt("dialogs.pushBranches") }}</b>
                <div ref="pushBranchTableRef" class="push-branch-table">
                  <div class="push-branch-head">
                    <span>{{ gt("dialogs.pushQuestion") }}</span
                    ><span>{{ gt("dialogs.localBranch") }}</span
                    ><span>{{ gt("dialogs.remoteBranch") }}</span
                    ><span>{{ gt("dialogs.trackingQuestion") }}</span>
                  </div>
                  <button
                    v-for="branch in pushGitTreeDialog.branches"
                    :key="branch"
                    type="button"
                    class="push-branch-row"
                    :data-push-branch="branch"
                    :class="{
                      active: pushGitTreeDialog.selectedBranches[branch],
                    }"
                    @click="togglePushDialogBranch(branch)"
                  >
                    <span
                      ><input
                        type="checkbox"
                        :checked="pushGitTreeDialog.selectedBranches[branch]"
                        @click.stop="togglePushDialogBranch(branch)"
                    /></span>
                    <span>{{ branch }}</span>
                    <span>{{
                      getRemoteBranchForLocal(branch).replace(/^origin\//, "")
                    }}</span>
                    <span
                      class="push-branch-tracking-status"
                      :class="{
                        loading: pushBranchTrackingState(branch) === null,
                        untracked: pushBranchTrackingState(branch) === false,
                      }"
                      >{{ pushBranchTrackingLabel(branch) }}</span
                    >
                  </button>
                </div>
              </div>
              <pre
                v-if="pushGitTreeDialog.message || pushGitTreeDialog.visible"
                class="operation-message"
                >{{ pushGitTreeDialog.message || gt('dialogs.pushHint') }}</pre
              >
              <footer>
                <button
                  type="button"
                  @click="closePushGitTreeDialog"
                  :disabled="pushGitTreeDialogLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmPushGitTree"
                  :disabled="pushGitTreeDialogLoading"
                >
                  {{
                    pushGitTreeDialogLoading
                      ? gt("messages.pushing")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="branchManageDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeBranchManageDialog"
          >
            <section
              class="git-tree-operation-modal branch-manage-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="
                branchManageDialog.activeTab === 'create'
                  ? gt('dialogs.createBranch')
                  : gt('dialogs.deleteBranch')
              "
            >
              <div class="branch-manage-header">
                <h3>
                  {{
                    branchManageDialog.activeTab === "create"
                      ? gt("dialogs.createBranch")
                      : gt("dialogs.deleteBranch")
                  }}
                </h3>
                <div
                  class="branch-manage-tabs"
                  role="tablist"
                  :aria-label="gt('dialogs.branchManage')"
                >
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="branchManageDialog.activeTab === 'create'"
                    :class="{
                      active: branchManageDialog.activeTab === 'create',
                    }"
                    :disabled="branchManageDialogLoading"
                    @click="switchBranchManageTab('create')"
                  >
                    {{ gt("dialogs.createBranch") }}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="branchManageDialog.activeTab === 'delete'"
                    :class="{
                      active: branchManageDialog.activeTab === 'delete',
                    }"
                    :disabled="branchManageDialogLoading"
                    @click="switchBranchManageTab('delete')"
                  >
                    {{ gt("dialogs.deleteBranch") }}
                  </button>
                </div>
              </div>

              <template v-if="branchManageDialog.activeTab === 'create'">
                <div class="operation-readonly-row">
                  <span>{{ gt("dialogs.currentBranch") }}</span>
                  <b>{{ selectedBranchName || data?.currentBranch || "—" }}</b>
                </div>
                <label class="operation-field branch-manage-create-field">
                  <span>{{ gt("dialogs.newBranch") }}</span>
                  <input
                    v-model="branchManageDialog.newBranchName"
                    type="text"
                    :disabled="branchManageDialogLoading"
                    :placeholder="gt('dialogs.branchPlaceholder')"
                  />
                </label>
                <div class="branch-manage-hint">
                  {{
                    branchManageDialog.newBranchName.trim() &&
                    !isValidBranchName(branchManageDialog.newBranchName.trim())
                      ? gt("dialogs.invalidBranchName")
                      : branchManageDialog.newBranchName.trim() &&
                          localBranchItems.includes(
                            branchManageDialog.newBranchName.trim(),
                          )
                        ? gt("dialogs.branchExists")
                        : gt("dialogs.branchCreateHint")
                  }}
                </div>
                <div class="branch-manage-check-row">
                  <label>
                    <input
                      v-model="branchManageDialog.checkoutNewBranch"
                      type="checkbox"
                    />
                    {{ gt("dialogs.checkoutNewBranch") }}
                  </label>
                </div>
              </template>

              <template v-else>
                <div class="branch-manage-delete-title">
                  {{ gt("dialogs.deleteBranchSelect") }}
                </div>
                <div class="branch-manage-delete-list">
                  <label
                    v-for="branch in deletableBranchItems"
                    :key="branch.key"
                    class="branch-manage-delete-row"
                    :class="{
                      'is-protected': isProtectedLocalBranch(branch),
                    }"
                    :title="
                      isProtectedLocalBranch(branch)
                        ? gt('messages.cannotDeleteCurrentBranch', {
                            branch: branch.name,
                          })
                        : undefined
                    "
                  >
                    <input
                      type="checkbox"
                      :checked="
                        branchManageDialog.selectedDeleteBranches[branch.key]
                      "
                      :disabled="
                        branchManageDialogLoading ||
                        isProtectedLocalBranch(branch)
                      "
                      @change="toggleDeleteBranch(branch)"
                    />
                    <span class="branch-manage-delete-name">{{
                      branch.label
                    }}</span>
                    <span class="branch-manage-delete-type">
                      {{
                        branch.current
                          ? gt("dialogs.branchTypeCurrent")
                          : branch.type === "remote"
                            ? gt("dialogs.branchTypeRemote")
                            : gt("dialogs.branchTypeLocal")
                      }}
                    </span>
                  </label>
                  <div
                    v-if="!deletableBranchItems.length"
                    class="git-tree-loading inline-detail-loading"
                  >
                    {{ gt("dialogs.noDeletableBranches") }}
                  </div>
                </div>
                <div class="branch-manage-delete-summary">
                  {{
                    gt("dialogs.selectedBranchCount", {
                      count: selectedDeleteBranchCount,
                    })
                  }}
                </div>
              </template>

              <pre
                v-if="branchManageDialog.message"
                class="operation-message"
                >{{ branchManageDialog.message }}</pre
              >

              <footer>
                <button
                  type="button"
                  @click="closeBranchManageDialog"
                  :disabled="branchManageDialogLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  v-if="branchManageDialog.activeTab === 'create'"
                  type="button"
                  class="primary"
                  @click="confirmCreateBranch"
                  :disabled="branchManageDialogLoading || !canCreateBranch"
                >
                  {{
                    branchManageDialogLoading
                      ? gt("dialogs.creating")
                      : gt("dialogs.createBranch")
                  }}
                </button>
                <button
                  v-else
                  type="button"
                  class="primary"
                  @click="confirmDeleteBranches"
                  :disabled="
                    branchManageDialogLoading || !selectedDeleteBranchCount
                  "
                >
                  {{
                    branchManageDialogLoading
                      ? gt("dialogs.preparingDelete")
                      : selectedDeleteBranchCount > 1
                        ? gt("dialogs.deleteBranchesButton", {
                            count: selectedDeleteBranchCount,
                          })
                        : gt("dialogs.deleteBranch")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="remoteBranchCheckoutDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeRemoteBranchCheckoutDialog"
          >
            <section
              class="git-tree-operation-modal remote-branch-checkout-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.checkoutBranch')"
            >
              <h3>{{ gt("dialogs.checkoutBranch") }}</h3>
              <label class="operation-field">
                <span>{{ gt("dialogs.checkoutRemoteBranch") }}</span>
                <input
                  :value="remoteBranchCheckoutDialog.remoteBranch"
                  type="text"
                  disabled
                />
              </label>
              <label class="operation-field">
                <span>{{ gt("dialogs.newLocalBranchName") }}</span>
                <input
                  v-model="remoteBranchCheckoutDialog.newBranchName"
                  type="text"
                  :disabled="remoteBranchCheckoutLoading"
                  :placeholder="gt('dialogs.newLocalBranchPlaceholder')"
                />
              </label>
              <div class="branch-manage-check-row remote-check-row">
                <label>
                  <input
                    v-model="remoteBranchCheckoutDialog.trackRemote"
                    type="checkbox"
                    :disabled="remoteBranchCheckoutLoading"
                  />
                  {{ gt("dialogs.trackRemoteBranch") }}
                </label>
              </div>
              <pre
                v-if="remoteBranchCheckoutDialog.message"
                class="operation-message"
                >{{ remoteBranchCheckoutDialog.message }}</pre
              >
              <footer>
                <button
                  type="button"
                  @click="closeRemoteBranchCheckoutDialog"
                  :disabled="remoteBranchCheckoutLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmRemoteBranchCheckout"
                  :disabled="remoteBranchCheckoutLoading"
                >
                  {{
                    remoteBranchCheckoutLoading
                      ? gt("dialogs.checkingOut")
                      : gt("dialogs.checkout")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="branchDeleteConfirmDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeBranchDeleteConfirmDialog"
          >
            <section
              class="git-tree-operation-modal branch-delete-confirm-modal"
              :class="{ blocked: deleteConfirmBlocked }"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.confirmDeleteBranch')"
            >
              <h3>{{ gt("dialogs.confirmDeleteBranch") }}</h3>
              <p class="branch-delete-confirm-desc">
                {{
                  deleteConfirmBranches.length > 1
                    ? gt("dialogs.deleteBranchesQuestion", {
                        count: deleteConfirmBranches.length,
                      })
                    : gt("dialogs.deleteBranchQuestion")
                }}
              </p>
              <div
                v-if="deleteConfirmBranches.length === 1"
                class="operation-readonly-row"
              >
                <span>{{ gt("dialogs.branchName") }}</span>
                <b>{{ deleteConfirmBranches[0]?.name || "—" }}</b>
              </div>
              <div v-else class="branch-delete-confirm-list">
                <div class="branch-delete-confirm-list-title">
                  {{
                    gt("dialogs.deleteBranchListTitle", {
                      count: deleteConfirmBranches.length,
                    })
                  }}
                </div>
                <div
                  class="branch-manage-delete-list branch-delete-confirm-list-body"
                >
                  <div
                    v-for="branch in deleteConfirmBranches"
                    :key="branch.key"
                    class="branch-manage-delete-row branch-delete-confirm-row"
                  >
                    <span class="branch-manage-delete-name">{{
                      branch.label
                    }}</span>
                    <span class="branch-manage-delete-type">
                      {{
                        isProtectedLocalBranch(branch)
                          ? gt("dialogs.branchTypeCurrent")
                          : branch.type === "remote"
                            ? gt("dialogs.branchTypeRemote")
                            : gt("dialogs.branchTypeLocal")
                      }}
                    </span>
                  </div>
                </div>
              </div>
              <div class="branch-delete-confirm-checks">
                <label>
                  <input
                    v-model="branchDeleteConfirmDialog.force"
                    type="checkbox"
                    :disabled="branchDeleteConfirmLoading"
                  />
                  {{ gt("dialogs.forceDelete") }}
                </label>
                <label v-if="deleteConfirmHasLocalBranches">
                  <input
                    v-model="branchDeleteConfirmDialog.deleteRemote"
                    type="checkbox"
                    :disabled="branchDeleteConfirmLoading"
                  />
                  {{
                    deleteConfirmBranches.length === 1
                      ? gt("dialogs.deleteRemoteBranch", {
                          remote: deleteConfirmBranches[0].remote || "origin",
                          branch:
                            deleteConfirmBranches[0].remoteBranch ||
                            deleteConfirmBranches[0].name ||
                            "—",
                        })
                      : gt("dialogs.deleteRemoteBranchForAll")
                  }}
                </label>
                <label v-else>
                  <input type="checkbox" checked disabled />
                  {{
                    deleteConfirmBranches.length === 1
                      ? gt("dialogs.deleteRemoteBranch", {
                          remote: deleteConfirmBranches[0].remote || "origin",
                          branch:
                            deleteConfirmBranches[0].remoteBranch ||
                            deleteConfirmBranches[0].name ||
                            "—",
                        })
                      : gt("dialogs.deleteRemoteBranchForAll")
                  }}
                </label>
              </div>
              <pre
                v-if="branchDeleteConfirmDialog.message"
                class="operation-message"
                :class="{
                  'branch-delete-blocked-message': deleteConfirmBlocked,
                }"
                role="alert"
                >{{ branchDeleteConfirmDialog.message }}</pre
              >
              <footer>
                <button
                  type="button"
                  @click="closeBranchDeleteConfirmDialog"
                  :disabled="branchDeleteConfirmLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmBranchDelete"
                  :disabled="branchDeleteConfirmLoading || deleteConfirmBlocked"
                >
                  {{
                    branchDeleteConfirmLoading
                      ? gt("dialogs.deleting")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="branchRenameDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeBranchRenameDialog"
          >
            <section
              class="git-tree-operation-modal branch-rename-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.renameBranch')"
            >
              <h3>{{ gt("dialogs.renameBranch") }}</h3>
              <div class="operation-readonly-row">
                <span>{{ gt("dialogs.currentBranch") }}</span>
                <b>{{ branchRenameDialog.oldBranch || "—" }}</b>
              </div>
              <label class="operation-field branch-manage-create-field">
                <span>{{ gt("dialogs.newName") }}</span>
                <input
                  v-model="branchRenameDialog.newBranch"
                  type="text"
                  :disabled="branchRenameLoading"
                  :placeholder="gt('dialogs.branchPlaceholder')"
                  autofocus
                />
              </label>
              <pre
                v-if="branchRenameDialog.message"
                class="operation-message"
                >{{ branchRenameDialog.message }}</pre
              >
              <footer>
                <button
                  type="button"
                  @click="closeBranchRenameDialog"
                  :disabled="branchRenameLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmBranchRename"
                  :disabled="
                    branchRenameLoading || !branchRenameDialog.newBranch.trim()
                  "
                >
                  {{
                    branchRenameLoading
                      ? gt("dialogs.renaming")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="mergeGitTreeDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeMergeGitTreeDialog"
          >
            <section
              class="git-tree-operation-modal merge-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('actions.merge')"
            >
              <h3>{{ gt("actions.merge") }}</h3>
              <div
                class="merge-operation-tabs"
                role="tablist"
                :aria-label="gt('dialogs.mergeMethod')"
              >
                <button
                  type="button"
                  role="tab"
                  :aria-selected="mergeGitTreeDialog.activeTab === 'version'"
                  :class="{
                    active: mergeGitTreeDialog.activeTab === 'version',
                  }"
                  :disabled="mergeGitTreeDialogLoading"
                  @click="
                    mergeGitTreeDialog.activeTab = 'version';
                    mergeGitTreeDialog.message = '';
                    mergeGitTreeDialog.errorHint = '';
                    closeMergeGitTreeDialogMenu();
                  "
                >
                  {{ gt("dialogs.mergeByVersion") }}
                </button>
                <button
                  type="button"
                  role="tab"
                  :aria-selected="mergeGitTreeDialog.activeTab === 'branch'"
                  :class="{ active: mergeGitTreeDialog.activeTab === 'branch' }"
                  :disabled="mergeGitTreeDialogLoading"
                  @click="
                    mergeGitTreeDialog.activeTab = 'branch';
                    mergeGitTreeDialog.message = '';
                    mergeGitTreeDialog.errorHint = '';
                    closeMergeVersionBranchMenu();
                  "
                >
                  {{ gt("dialogs.mergeByBranch") }}
                </button>
              </div>
              <template v-if="mergeGitTreeDialog.activeTab === 'branch'">
                <div class="operation-field searchable-select-field">
                  <span>{{ gt("dialogs.mergeFromBranch") }}</span>
                  <div
                    ref="mergeGitTreeDialogSelectRef"
                    class="searchable-select"
                    :class="{
                      open: mergeGitTreeDialogMenuOpen,
                      disabled: mergeGitTreeDialogLoading,
                    }"
                  >
                    <button
                      type="button"
                      class="searchable-select-trigger"
                      :disabled="mergeGitTreeDialogLoading"
                      :aria-haspopup="'listbox'"
                      :aria-expanded="mergeGitTreeDialogMenuOpen"
                      @click.stop="
                        mergeGitTreeDialogMenuOpen
                          ? closeMergeGitTreeDialogMenu()
                          : openMergeGitTreeDialogMenu()
                      "
                    >
                      <span class="searchable-select-trigger-text">{{
                        mergeGitTreeDialogSelectedLabel
                      }}</span>
                      <svg
                        viewBox="0 0 20 20"
                        aria-hidden="true"
                        class="searchable-select-trigger-icon"
                      >
                        <path
                          d="M6 8.5 10 12.5l4-4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.9"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                    <Transition name="select-popover">
                      <div
                        v-if="mergeGitTreeDialogMenuOpen"
                        class="searchable-select-popover"
                        role="listbox"
                        @click.stop
                      >
                        <div class="searchable-select-search">
                          <span>⌕</span>
                          <input
                            ref="mergeGitTreeDialogSearchInputRef"
                            v-model="mergeGitTreeDialogSearch"
                            type="search"
                            :placeholder="gt('nav.branchSearchPlaceholder')"
                            @keydown.esc.stop="closeMergeGitTreeDialogMenu"
                          />
                        </div>
                        <div class="searchable-select-list">
                          <button
                            v-for="branch in filteredMergeGitTreeDialogBranches"
                            :key="branch"
                            type="button"
                            class="searchable-select-option"
                            :class="{
                              active:
                                mergeGitTreeDialog.sourceBranch === branch,
                            }"
                            role="option"
                            :aria-selected="
                              mergeGitTreeDialog.sourceBranch === branch
                            "
                            :title="mergeSourceDisplayName(branch)"
                            @click="selectMergeGitTreeDialogBranch(branch)"
                          >
                            <span class="searchable-select-option-main">{{
                              mergeSourceDisplayName(branch)
                            }}</span>
                            <small>{{ mergeSourceSmallLabel(branch) }}</small>
                          </button>
                          <div
                            v-if="!filteredMergeGitTreeDialogBranches.length"
                            class="searchable-select-empty"
                          >
                            {{ gt("nav.branchSearchEmpty") }}
                          </div>
                        </div>
                      </div>
                    </Transition>
                  </div>
                </div>
                <div class="operation-readonly-row">
                  <span>{{ gt("dialogs.mergeToCurrentBranch") }}</span
                  ><b>{{ selectedBranchName || data?.currentBranch || "—" }}</b>
                </div>
              </template>
              <template v-else>
                <div class="merge-version-title">
                  {{ gt("dialogs.selectCommitToMerge") }}
                </div>
                <div class="merge-version-hash-search">
                  <span class="merge-version-hash-search-icon">⌕</span>
                  <input
                    v-model="mergeVersionHashSearch"
                    type="search"
                    :placeholder="gt('dialogs.hashSearchPlaceholder')"
                    :disabled="mergeGitTreeDialogLoading"
                    @keydown.enter="searchMergeVersionByHash"
                  />
                  <button
                    type="button"
                    class="merge-version-hash-search-btn"
                    :disabled="
                      mergeVersionHashSearchLoading || mergeGitTreeDialogLoading
                    "
                    @click="searchMergeVersionByHash"
                  >
                    {{
                      mergeVersionHashSearchLoading
                        ? gt("dialogs.hashSearchLoading")
                        : gt("dialogs.mergeByHash")
                    }}
                  </button>
                </div>
                <div
                  ref="mergeVersionBranchSelectRef"
                  class="merge-version-branch-filter"
                >
                  <button
                    type="button"
                    class="filterbar-dropdown"
                    :class="{ open: mergeVersionBranchMenuOpen }"
                    :disabled="mergeGitTreeDialogLoading"
                    aria-haspopup="listbox"
                    :aria-expanded="mergeVersionBranchMenuOpen"
                    @click.stop="
                      mergeVersionBranchMenuOpen
                        ? closeMergeVersionBranchMenu()
                        : openMergeVersionBranchMenu()
                    "
                  >
                    <span>{{ mergeVersionBranchFilterLabel }}</span>
                    <svg
                      viewBox="0 0 20 20"
                      aria-hidden="true"
                      class="filterbar-dropdown-icon"
                    >
                      <path
                        d="M6 8.5 10 12.5l4-4"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.9"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                  <Transition name="branch-scope-menu">
                    <div
                      v-if="mergeVersionBranchMenuOpen"
                      class="filterbar-dropdown-menu merge-version-branch-menu"
                      @click.stop
                    >
                      <div class="filterbar-dropdown-search">
                        <span>⌕</span>
                        <input
                          ref="mergeVersionBranchSearchInputRef"
                          v-model="mergeVersionBranchSearch"
                          type="search"
                          :placeholder="gt('nav.branchSearchPlaceholder')"
                          @keydown.esc.stop="closeMergeVersionBranchMenu"
                        />
                      </div>
                      <div class="filterbar-dropdown-list">
                        <button
                          type="button"
                          class="filterbar-dropdown-item"
                          :class="{
                            active: !mergeVersionBranchFilter,
                          }"
                          @click.stop="selectMergeVersionBranch('')"
                        >
                          {{ gt("filters.allBranches") }}
                        </button>
                        <button
                          v-for="branch in filteredMergeVersionBranchNames"
                          :key="branch"
                          type="button"
                          class="filterbar-dropdown-item c-ellipsis-single"
                          :class="{
                            active: mergeVersionBranchFilter === branch,
                          }"
                          :title="branch"
                          @click.stop="selectMergeVersionBranch(branch)"
                        >
                          {{ branch }}
                        </button>
                        <div
                          v-if="
                            mergeVersionBranchSearch &&
                            !filteredMergeVersionBranchNames.length
                          "
                          class="filterbar-dropdown-empty"
                        >
                          {{ gt("nav.branchSearchEmpty") }}
                        </div>
                      </div>
                    </div>
                  </Transition>
                </div>
                <div
                  ref="mergeVersionCommitListRef"
                  class="merge-version-commit-list"
                  @scroll="handleMergeVersionCommitListScroll"
                >
                  <button
                    v-for="commit in filteredMergeVersionCommits"
                    :key="commit.hash"
                    type="button"
                    class="merge-version-commit-row"
                    :class="{
                      active: mergeGitTreeDialog.sourceCommit === commit.hash,
                    }"
                    :data-merge-version-commit-hash="commit.hash"
                    :disabled="mergeGitTreeDialogLoading"
                    @click="mergeGitTreeDialog.sourceCommit = commit.hash"
                  >
                    <span class="merge-version-commit-subject">
                      <em
                        v-for="ref in normalizeRefs(commit.refs)"
                        :key="`${commit.hash}-${ref}`"
                      >
                        {{ ref }}
                      </em>
                      {{ commit.subject }}
                    </span>
                    <span class="merge-version-commit-hash">{{
                      commit.shortHash
                    }}</span>
                    <span
                      class="merge-version-commit-author"
                      :title="commit.author"
                      >{{ shortAuthor(commit.author) }}</span
                    >
                  </button>
                  <div
                    v-if="mergeVersionCommitListLoading"
                    class="git-tree-loading inline-detail-loading"
                  >
                    {{ gt("table.loadMore") }}
                  </div>
                  <div
                    v-else-if="!filteredMergeVersionCommits.length"
                    class="git-tree-loading inline-detail-loading"
                  >
                    {{ gt("dialogs.noMergeVersions") }}
                  </div>
                </div>
                <div class="operation-readonly-row merge-version-target-row">
                  <span>{{ gt("dialogs.mergeToCurrentBranch") }}</span
                  ><b>{{ selectedBranchName || data?.currentBranch || "—" }}</b>
                </div>
              </template>
              <pre
                v-if="mergeGitTreeDialog.message || mergeGitTreeDialog.visible"
                class="operation-message"
                >{{ mergeGitTreeDialog.message || gt('dialogs.mergeHint') }}</pre
              >
              <p
                v-if="mergeGitTreeDialog.errorHint"
                class="merge-error-hint"
                role="alert"
              >
                {{ mergeGitTreeDialog.errorHint }}
              </p>
              <footer>
                <button
                  type="button"
                  @click="closeMergeGitTreeDialog"
                  :disabled="mergeGitTreeDialogLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmMergeGitTree"
                  :disabled="mergeGitTreeDialogLoading"
                >
                  {{
                    mergeGitTreeDialogLoading
                      ? gt("dialogs.merging")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Teleport to="body">
          <div
            v-if="fileOpenMenu.visible"
            class="git-file-open-menu"
            :style="fileOpenMenuStyle"
            role="menu"
            @click.stop
            @mouseleave="closeFileOpenMenu"
          >
            <button
              v-for="item in availableFileOpenApps"
              :key="item.id"
              type="button"
              class="git-file-open-menu-item"
              role="menuitem"
              @click="openGitTreeFileWithApp(item)"
            >
              <img
                class="git-file-open-app-icon"
                :src="item.iconSrc"
                alt=""
                aria-hidden="true"
              />
              <span>{{ item.displayLabel }}</span>
            </button>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="diffContextMenu.visible"
            class="git-diff-context-menu"
            :style="diffContextMenuStyle"
            @click.stop
            @mouseleave="closeDiffContextMenu"
          >
            <button type="button" @click="openDiffFileWithEditor('vscode')">
              打开 VS Code 当前文件第 {{ diffContextMenu.line }} 行
            </button>
            <button type="button" @click="openDiffFileWithEditor('cursor')">
              打开 Cursor 当前文件第 {{ diffContextMenu.line }} 行
            </button>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="workspaceFileContextMenu.visible"
            class="workspace-file-context-menu"
            :style="{
              left: `${workspaceFileContextMenu.x}px`,
              top: `${workspaceFileContextMenu.y}px`,
            }"
            @mouseleave="closeWorkspaceFileContextMenu"
          >
            <button
              type="button"
              @click="openWorkspaceFileActionConfirmDialog('discard')"
            >
              {{ gt("menus.discardFile") }}
            </button>
            <button
              type="button"
              @click="openWorkspaceFileActionConfirmDialog('remove')"
            >
              {{ gt("menus.removeFile") }}
            </button>
            <button type="button" @click="revealWorkspaceFileInFinder()">
              {{ gt("menus.showInFinder") }}
            </button>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="gitTreeSearchCommitContextMenu.visible"
            class="git-tree-search-commit-context-menu"
            :style="{
              left: `${gitTreeSearchCommitContextMenu.x}px`,
              top: `${gitTreeSearchCommitContextMenu.y}px`,
            }"
            @click.stop
            @mouseleave="closeGitTreeSearchCommitContextMenu"
          >
            <button type="button" @click="showSearchCommitInFullHistory">
              在完整历史视图中查看
            </button>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="gitLogCommitContextMenu.visible"
            class="git-tree-search-commit-context-menu"
            :style="{
              left: `${gitLogCommitContextMenu.x}px`,
              top: `${gitLogCommitContextMenu.y}px`,
            }"
            @click.stop
            @mouseleave="closeGitLogCommitContextMenu"
          >
            <button type="button" @click="openCommitAnalysisDialog">
              版本详情
            </button>
            <button
              type="button"
              :disabled="gitLogContextMenuCommitMarked"
              :title="gitLogContextMenuCommitMarked ? '该版本已打标' : ''"
              @click="handleMarkCommitFromContextMenu"
            >
              打标
            </button>
            <button type="button" @click="handleCopyShortHashFromContextMenu">
              复制短hash
            </button>
          </div>
        </Teleport>

        <Transition name="modal-fade">
          <div
            v-if="commitAnalysisDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeCommitAnalysisDialog"
          >
            <section
              class="git-tree-operation-modal commit-analysis-modal"
              role="dialog"
              aria-modal="true"
              aria-label="版本详情"
            >
              <h3>版本详情</h3>
              <div
                v-if="commitAnalysisDialog.loading"
                class="git-tree-loading inline-detail-loading"
              >
                正在分析该版本…
              </div>
              <template v-else>
                <pre
                  v-if="commitAnalysisDialog.message"
                  class="operation-message"
                  >{{ commitAnalysisDialog.message }}</pre
                >
                <div
                  v-if="commitAnalysisDialog.commit"
                  class="commit-analysis-body"
                >
                  <div class="commit-analysis-row">
                    <span>提交</span>
                    <b>{{ commitAnalysisDialog.commit.hash }} ({{
                      commitAnalysisDialog.commit.shortHash
                    }})</b>
                  </div>
                  <div class="commit-analysis-row">
                    <span>标题</span>
                    <b>{{ commitAnalysisDialog.commit.subject }}</b>
                  </div>
                  <div class="commit-analysis-row">
                    <span>作者</span>
                    <b>{{ commitAnalysisDialog.commit.author }}</b>
                  </div>
                  <div class="commit-analysis-row">
                    <span>日期</span>
                    <b>{{ commitAnalysisDialog.commit.date }}</b>
                  </div>
                  <div class="commit-analysis-row">
                    <span>本地分支</span>
                    <b>{{
                      commitAnalysisDialog.localBranches.length
                        ? commitAnalysisDialog.localBranches.join("、")
                        : "—"
                    }}</b>
                  </div>
                  <div class="commit-analysis-row">
                    <span>远端分支</span>
                    <b>{{
                      commitAnalysisDialog.remoteBranches.length
                        ? commitAnalysisDialog.remoteBranches.join("、")
                        : "—"
                    }}</b>
                  </div>
                  <div
                    class="commit-analysis-row"
                    v-if="commitAnalysisDialog.isMerge"
                  >
                    <span>合并点</span>
                    <b>是</b>
                  </div>
                  <template v-if="commitAnalysisDialog.isMerge">
                    <div class="commit-analysis-row">
                      <span>共同祖先</span>
                      <b>
                        <a
                          v-if="commitAnalysisDialog.mergeBaseHash"
                          href="javascript:void(0)"
                          class="commit-analysis-jump"
                          :title="`跳转到共同祖先 ${commitAnalysisDialog.mergeBaseHash}`"
                          @click.prevent="jumpToMergeBaseCommit"
                          >{{
                            commitAnalysisDialog.mergeBaseShortHash || "—"
                          }}</a
                        >
                        <template v-else>{{
                          commitAnalysisDialog.mergeBaseShortHash || "—"
                        }}</template
                        >{{
                          commitAnalysisDialog.mergeBaseSubject
                            ? ` · ${commitAnalysisDialog.mergeBaseSubject}`
                            : ""
                        }}
                      </b>
                    </div>
                    <div class="commit-analysis-row">
                      <span>祖先所在分支</span>
                      <b>{{
                        commitAnalysisDialog.mergeBaseBranches.length
                          ? commitAnalysisDialog.mergeBaseBranches.join("、")
                          : "—"
                      }}</b>
                    </div>
                    <div class="commit-analysis-parent-list">
                      <div
                        v-for="parent in commitAnalysisDialog.parentInfo"
                        :key="parent.hash"
                        class="commit-analysis-parent"
                      >
                        <span>父提交 {{ parent.shortHash }}</span>
                        <b
                          >{{ parent.branch || "—" }} · 领先
                          {{ parent.commitsAhead }} 个版本</b
                        >
                      </div>
                    </div>
                    <p class="commit-analysis-narrative">
                      {{ commitAnalysisNarrative }}
                    </p>
                  </template>
                </div>
              </template>
              <footer>
                <button type="button" @click="closeCommitAnalysisDialog">
                  {{ gt("dialogs.close") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Teleport to="body">
          <div
            v-if="branchContextMenu.visible"
            class="branch-context-menu"
            :style="{
              left: `${branchContextMenu.x}px`,
              top: `${branchContextMenu.y}px`,
            }"
            @mouseleave="closeBranchContextMenu"
          >
            <template v-if="branchContextMenu.type === 'section'">
              <button type="button" @click="handleCreateBranchFromContextMenu">
                {{ gt("menus.createBranch") }}
              </button>
              <button
                type="button"
                @click="handleDeleteBranchesFromContextMenu"
              >
                {{ gt("menus.deleteBranch") }}
              </button>
            </template>
            <template v-else-if="branchContextMenu.type === 'local'">
              <button type="button" @click="handleRenameBranchFromContextMenu">
                {{ gt("menus.rename") }}
              </button>
              <button type="button" @click="handleDeleteBranchFromContextMenu">
                {{ gt("menus.deleteCurrentBranch") }}
              </button>
              <button
                type="button"
                @click="openTrackRemoteBranchDialog(branchContextMenu.branch)"
              >
                {{ gt("menus.trackRemoteBranch") }}
              </button>
              <button
                type="button"
                @click="handleCopyBranchNameFromContextMenu"
              >
                {{ gt("menus.copyBranchName") }}
              </button>
            </template>
            <template v-else>
              <button
                type="button"
                @click="handleDeleteRemoteBranchFromContextMenu"
              >
                {{ gt("menus.deleteCurrentBranch") }}
              </button>
              <button
                type="button"
                @click="handleCopyBranchNameFromContextMenu"
              >
                {{ gt("menus.copyBranchName") }}
              </button>
            </template>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="stashContextMenu.visible"
            class="stash-context-menu"
            :style="{
              left: `${stashContextMenu.x}px`,
              top: `${stashContextMenu.y}px`,
            }"
            @mouseleave="closeStashContextMenu"
          >
            <button
              type="button"
              @click="openStashApplyDialog(stashContextMenu.ref)"
            >
              {{ gt("menus.applyStash") }}
            </button>
            <button
              type="button"
              @click="openStashDropDialog(stashContextMenu.ref)"
            >
              {{ gt("menus.deleteStash") }}
            </button>
          </div>
        </Teleport>

        <Teleport to="body">
          <div
            v-if="projectContextMenu.visible"
            class="project-context-menu"
            :style="{
              left: `${projectContextMenu.x}px`,
              top: `${projectContextMenu.y}px`,
            }"
            @click.stop
            @mouseleave="closeProjectContextMenu"
          >
            <button
              v-if="canUseSourceTreeCli"
              type="button"
              @click="openProjectWithSourceTree(projectContextMenu.projectId)"
            >
              {{ gt("menus.openWithSourceTree") }}
            </button>
          </div>
        </Teleport>

        <Transition name="modal-fade">
          <div
            v-if="workspaceFileActionConfirmDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeWorkspaceFileActionConfirmDialog"
          >
            <section
              class="git-tree-operation-modal workspace-bulk-confirm-modal workspace-file-confirm-modal"
              :class="`tone-${workspaceFileActionDialogTone}`"
              role="dialog"
              aria-modal="true"
              :aria-label="workspaceFileActionDialogTitle"
            >
              <div class="workspace-bulk-confirm-head">
                <span class="workspace-bulk-confirm-icon" aria-hidden="true">
                  {{
                    workspaceFileActionConfirmDialog.action === "discard"
                      ? "↺"
                      : "⌫"
                  }}
                </span>
                <div>
                  <h3>{{ workspaceFileActionDialogTitle }}</h3>
                  <p>
                    {{
                      gt("dialogs.fileActionDesc", {
                        action: workspaceFileActionDialogActionText,
                      })
                    }}
                  </p>
                </div>
              </div>
              <div class="workspace-bulk-confirm-warning">
                <strong>{{ gt("dialogs.confirmOperation") }}</strong>
                <span
                  v-if="workspaceFileActionConfirmDialog.action === 'discard'"
                >
                  {{ gt("dialogs.discardWarning") }}
                </span>
                <span v-else>
                  {{ gt("dialogs.removeWarning") }}
                </span>
              </div>
              <div class="workspace-bulk-confirm-files">
                <div class="workspace-bulk-confirm-files-title">
                  <span>{{ gt("dialogs.affectedFiles") }}</span>
                  <small>{{ gt("dialogs.fileCount", { count: 1 }) }}</small>
                </div>
                <ul>
                  <li :title="workspaceFileActionConfirmDialog.filePath">
                    <span class="file-badge">{{
                      workspaceFileActionConfirmDialog.action === "discard"
                        ? "…"
                        : "-"
                    }}</span>
                    <code>{{ workspaceFileActionConfirmDialog.filePath }}</code>
                  </li>
                </ul>
              </div>
              <footer>
                <button
                  type="button"
                  @click="closeWorkspaceFileActionConfirmDialog"
                  :disabled="workspaceFileActionLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary danger"
                  @click="
                    workspaceFileActionConfirmDialog.action === 'discard'
                      ? discardWorkspaceFile(
                          workspaceFileActionConfirmDialog.filePath,
                        )
                      : removeWorkspaceFile(
                          workspaceFileActionConfirmDialog.filePath,
                        )
                  "
                  :disabled="workspaceFileActionLoading"
                >
                  {{
                    workspaceFileActionLoading
                      ? gt("dialogs.runningAction", {
                          action: workspaceFileActionDialogActionText,
                        })
                      : gt("dialogs.confirmingAction", {
                          action: workspaceFileActionDialogActionText,
                        })
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="workspaceBulkActionConfirmDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeWorkspaceBulkActionConfirmDialog"
          >
            <section
              class="git-tree-operation-modal workspace-bulk-confirm-modal"
              :class="`tone-${workspaceBulkActionDialogTone}`"
              role="dialog"
              aria-modal="true"
              :aria-label="workspaceBulkActionDialogTitle"
            >
              <div class="workspace-bulk-confirm-head">
                <span class="workspace-bulk-confirm-icon" aria-hidden="true">
                  {{
                    workspaceBulkActionConfirmDialog.action === "discard"
                      ? "↺"
                      : "⌫"
                  }}
                </span>
                <div>
                  <h3>{{ workspaceBulkActionDialogTitle }}</h3>
                  <p>
                    {{
                      gt("dialogs.bulkDesc", {
                        count:
                          workspaceBulkActionConfirmDialog.filePaths.length,
                        action: workspaceBulkActionDialogActionText,
                      })
                    }}
                  </p>
                </div>
              </div>
              <div class="workspace-bulk-confirm-warning">
                <strong>{{ gt("dialogs.confirmOperation") }}</strong>
                <span
                  v-if="workspaceBulkActionConfirmDialog.action === 'discard'"
                >
                  {{ gt("dialogs.discardWarning") }}
                </span>
                <span v-else>
                  {{ gt("dialogs.removeWarning") }}
                </span>
              </div>
              <div class="workspace-bulk-confirm-files">
                <div class="workspace-bulk-confirm-files-title">
                  <span>{{ gt("dialogs.affectedFiles") }}</span>
                  <small>{{
                    gt("dialogs.fileCount", {
                      count: workspaceBulkActionConfirmDialog.filePaths.length,
                    })
                  }}</small>
                </div>
                <ul>
                  <li
                    v-for="filePath in workspaceBulkActionDialogVisiblePaths"
                    :key="filePath"
                    :title="filePath"
                  >
                    <span class="file-badge">{{
                      workspaceBulkActionConfirmDialog.action === "discard"
                        ? "…"
                        : "-"
                    }}</span>
                    <code>{{ filePath }}</code>
                  </li>
                </ul>
                <div
                  v-if="workspaceBulkActionDialogHiddenCount"
                  class="workspace-bulk-confirm-more"
                >
                  {{
                    gt("dialogs.hiddenFiles", {
                      count: workspaceBulkActionDialogHiddenCount,
                    })
                  }}
                </div>
              </div>
              <footer>
                <button
                  type="button"
                  @click="closeWorkspaceBulkActionConfirmDialog"
                  :disabled="workspaceFileActionLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary danger"
                  @click="confirmWorkspaceBulkAction"
                  :disabled="workspaceFileActionLoading"
                >
                  {{
                    workspaceFileActionLoading
                      ? gt("dialogs.runningAction", {
                          action: workspaceBulkActionDialogActionText,
                        })
                      : gt("dialogs.confirmingAction", {
                          action: workspaceBulkActionDialogActionText,
                        })
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="workspaceDiscardAllConfirmDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeWorkspaceDiscardAllConfirmDialog"
          >
            <section
              class="git-tree-operation-modal workspace-bulk-confirm-modal tone-warning"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.discardAllTitle')"
            >
              <div class="workspace-bulk-confirm-head">
                <span class="workspace-bulk-confirm-icon" aria-hidden="true">
                  ↺
                </span>
                <div>
                  <h3>{{ gt("dialogs.discardAllTitle") }}</h3>
                  <p>{{ gt("dialogs.discardAllDesc") }}</p>
                </div>
              </div>
              <div class="workspace-bulk-confirm-warning">
                <strong>{{ gt("dialogs.confirmOperation") }}</strong>
                <span>{{ gt("dialogs.discardAllWarning") }}</span>
              </div>
              <footer>
                <button
                  type="button"
                  @click="closeWorkspaceDiscardAllConfirmDialog"
                  :disabled="workspaceDiscardAllLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary danger"
                  @click="confirmWorkspaceDiscardAll"
                  :disabled="workspaceDiscardAllLoading"
                >
                  {{
                    workspaceDiscardAllLoading
                      ? gt("status.discarding")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="workspaceHunkDiscardConfirmDialog.visible"
            class="workspace-hunk-discard-confirm-overlay"
            @click.self="closeWorkspaceHunkDiscardConfirmDialog"
          >
            <section
              class="workspace-hunk-discard-confirm-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.confirmDiscardChanges')"
            >
              <div class="workspace-hunk-discard-confirm-icon-wrap">
                <div
                  class="workspace-hunk-discard-confirm-icon"
                  aria-hidden="true"
                >
                  <span></span>
                </div>
              </div>
              <h3>{{ gt("dialogs.confirmDiscardChanges") }}</h3>
              <p>{{ gt("dialogs.discardHunkQuestion") }}</p>
              <footer>
                <button
                  type="button"
                  class="cancel"
                  @click="closeWorkspaceHunkDiscardConfirmDialog"
                  :disabled="Boolean(workspaceHunkActionLoading)"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="discardWorkspaceHunk()"
                  :disabled="Boolean(workspaceHunkActionLoading)"
                >
                  {{
                    workspaceHunkActionLoading
                      ? gt("status.discarding")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="stashCreateDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeStashCreateDialog"
          >
            <section
              class="git-tree-operation-modal stash-create-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.stashTitle')"
            >
              <p class="stash-create-desc">
                {{ gt("dialogs.stashDesc") }}
              </p>
              <label class="operation-field stash-message-field">
                <span>{{ gt("dialogs.stashMessage") }}</span>
                <input
                  v-model="stashCreateDialog.message"
                  type="text"
                  :placeholder="gt('dialogs.optional')"
                  :disabled="stashOperationLoading"
                  autofocus
                />
              </label>
              <p class="stash-create-files">
                {{
                  gt("dialogs.selectedFileCount", {
                    count: selectedWorkspaceFileCount,
                  })
                }}
              </p>
              <pre v-if="stashCreateDialog.status" class="operation-message">{{
                stashCreateDialog.status
              }}</pre>
              <footer>
                <button
                  type="button"
                  @click="closeStashCreateDialog"
                  :disabled="stashOperationLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmCreateStash"
                  :disabled="
                    stashOperationLoading || !selectedWorkspaceFileCount
                  "
                >
                  {{
                    stashOperationLoading
                      ? gt("dialogs.stashing")
                      : gt("dialogs.stashTitle")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="stashApplyDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeStashApplyDialog"
          >
            <section
              class="git-tree-operation-modal stash-confirm-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.applyStashTitle')"
            >
              <div class="stash-app-icon" aria-hidden="true">⌘</div>
              <h3>{{ gt("dialogs.applyStashTitle") }}</h3>
              <p>
                {{
                  gt("dialogs.applyStashQuestion", {
                    name: selectedStashNameByRef(stashApplyDialog.ref),
                  })
                }}
              </p>
              <pre v-if="stashApplyDialog.status" class="operation-message">{{
                stashApplyDialog.status
              }}</pre>
              <footer class="stash-vertical-actions">
                <button
                  type="button"
                  class="primary"
                  @click="confirmApplyStash"
                  :disabled="stashOperationLoading"
                >
                  {{
                    stashOperationLoading
                      ? gt("dialogs.applying")
                      : gt("dialogs.confirm")
                  }}
                </button>
                <button
                  type="button"
                  @click="closeStashApplyDialog"
                  :disabled="stashOperationLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
              </footer>
              <label class="stash-apply-drop-row">
                <input
                  v-model="stashApplyDialog.dropAfterApply"
                  type="checkbox"
                  :disabled="stashOperationLoading"
                />
                {{ gt("dialogs.dropAfterApply") }}
              </label>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="stashDropDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeStashDropDialog"
          >
            <section
              class="git-tree-operation-modal stash-confirm-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('dialogs.confirmDelete')"
            >
              <div class="stash-app-icon" aria-hidden="true">⌘</div>
              <h3>{{ gt("dialogs.confirmDelete") }}</h3>
              <p>
                {{
                  gt("dialogs.dropStashQuestion", {
                    name: selectedStashNameByRef(stashDropDialog.ref),
                  })
                }}
              </p>
              <pre v-if="stashDropDialog.status" class="operation-message">{{
                stashDropDialog.status
              }}</pre>
              <footer>
                <button
                  type="button"
                  @click="closeStashDropDialog"
                  :disabled="stashOperationLoading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmDropStash"
                  :disabled="stashOperationLoading"
                >
                  {{
                    stashOperationLoading
                      ? gt("dialogs.deleting")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="branchSwitchDialog.visible"
            class="git-tree-error-modal-overlay"
            @click.self="closeBranchSwitchError"
          >
            <div class="git-tree-error-modal" role="dialog" aria-modal="true">
              <button
                type="button"
                class="git-tree-error-modal-close-icon"
                :aria-label="gt('dialogs.close')"
                :title="gt('dialogs.close')"
                @click="closeBranchSwitchError"
              >
                ×
              </button>
              <h3>{{ branchSwitchDialog.title }}</h3>
              <p class="git-tree-error-modal-desc">
                {{ gt("dialogs.branchSwitchErrorDesc") }}
              </p>
              <div class="git-tree-error-modal-command">
                <strong>{{ gt("dialogs.command") }}</strong>
                <code>{{ branchSwitchDialog.command || "git switch" }}</code>
              </div>
              <div class="git-tree-error-modal-output">
                <strong>{{ gt("dialogs.errorMessage") }}</strong>
                <pre>{{ branchSwitchDialog.message }}</pre>
              </div>
              <div class="git-tree-error-modal-actions">
                <button
                  type="button"
                  class="git-tree-error-modal-close"
                  @click="closeBranchSwitchError"
                >
                  {{ gt("dialogs.close") }}
                </button>
              </div>
            </div>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="commitMarkListDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeCommitMarkListDialog"
          >
            <section
              class="git-tree-operation-modal commit-mark-list-modal"
              role="dialog"
              aria-modal="true"
              aria-label="标记列表"
            >
              <div class="commit-mark-header">
                <h3>标记列表</h3>
                <div class="commit-mark-header-actions">
                  <button
                    type="button"
                    class="commit-mark-add-button"
                    @click="openCommitMarkCreateDialog()"
                  >
                    新增标记
                  </button>
                  <button
                    type="button"
                    class="commit-mark-close-button"
                    :aria-label="gt('dialogs.close')"
                    @click="closeCommitMarkListDialog"
                  >
                    ×
                  </button>
                </div>
              </div>
              <div class="commit-mark-search">
                <span>⌕</span>
                <input
                  v-model="commitMarkFilter"
                  type="search"
                  placeholder="搜索标记版本"
                />
              </div>
              <div v-if="commitMarkListDialog.loading" class="git-tree-loading inline-detail-loading">
                正在加载标记…
              </div>
              <div
                v-else-if="!commitMarks.length"
                class="commit-mark-empty"
              >
                暂无标记，点击右上角「新增标记」创建
              </div>
              <div v-else class="commit-mark-list">
                <div
                  v-for="mark in filteredCommitMarks"
                  :key="mark.id"
                  class="commit-mark-item"
                >
                  <span
                    class="commit-mark-dot"
                    :style="{ background: mark.color }"
                  ></span>
                  <div class="commit-mark-info">
                    <span
                      class="commit-mark-hash"
                      :title="mark.commitHash"
                      >{{ mark.commitHash.slice(0, 8) }}</span
                    >
                    <span class="commit-mark-subject">{{
                      commitSubjectOf(mark.commitHash)
                    }}</span>
                    <span
                      v-if="mark.remark"
                      class="commit-mark-remark"
                      :title="mark.remark"
                      >{{ mark.remark }}</span
                    >
                  </div>
                  <div class="commit-mark-actions">
                    <button
                      type="button"
                      class="commit-mark-jump-button"
                      :title="'跳转到对应 commit'"
                      @click="jumpToCommitMark(mark)"
                    >
                      跳转
                    </button>
                    <button
                      type="button"
                      class="commit-mark-delete-button"
                      :title="'删除标记'"
                      @click="deleteCommitMark(mark)"
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div
                  v-if="!filteredCommitMarks.length"
                  class="commit-mark-empty"
                >
                  没有匹配的标记
                </div>
              </div>
              <footer>
                <button type="button" @click="closeCommitMarkListDialog">
                  {{ gt("dialogs.close") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="commitMarkCreateDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeCommitMarkCreateDialog"
          >
            <section
              class="git-tree-operation-modal commit-mark-create-modal"
              role="dialog"
              aria-modal="true"
              aria-label="新增标记"
            >
              <h3>新增标记</h3>
              <label class="operation-field">
                <span>目标版本（短hash）</span>
                <input
                  v-model="commitMarkCreateDialog.targetHash"
                  type="text"
                  :disabled="commitMarkCreateDialog.loading"
                  placeholder="输入 commit 短 hash（如 3a8a5c6）"
                  autofocus
                />
              </label>
              <div class="commit-mark-color-field">
                <span>标记颜色</span>
                <div class="commit-mark-color-options">
                  <button
                    v-for="color in commitMarkColorOptions"
                    :key="color"
                    type="button"
                    class="commit-mark-color-option"
                    :class="{
                      active: commitMarkCreateDialog.color === color,
                    }"
                    :style="{ background: color }"
                    :title="color"
                    @click="commitMarkCreateDialog.color = color"
                  ></button>
                </div>
              </div>
              <div
                class="commit-mark-color-preview"
                v-if="commitMarkCreateDialog.color"
              >
                将高亮为
                <span
                  class="commit-mark-dot"
                  :style="{ background: commitMarkCreateDialog.color }"
                ></span>
              </div>
              <label class="operation-field commit-mark-remark-field">
                <span>备注</span>
                <textarea
                  v-model="commitMarkCreateDialog.remark"
                  :disabled="commitMarkCreateDialog.loading"
                  placeholder="添加备注内容（可选）"
                  rows="3"
                ></textarea>
              </label>
              <pre
                v-if="commitMarkCreateDialog.message"
                class="operation-message"
                >{{ commitMarkCreateDialog.message }}</pre
              >
              <footer>
                <button
                  type="button"
                  @click="closeCommitMarkCreateDialog"
                  :disabled="commitMarkCreateDialog.loading"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  @click="confirmCommitMarkCreate"
                  :disabled="commitMarkCreateDialog.loading"
                >
                  {{
                    commitMarkCreateDialog.loading ? "添加中…" : "确认添加"
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>

        <Transition name="modal-fade">
          <div
            v-if="commitRangeDialog.visible"
            class="git-tree-operation-modal-overlay"
            @click.self="closeCommitRangeDialog"
          >
            <section
              class="git-tree-operation-modal commit-range-modal"
              role="dialog"
              aria-modal="true"
              :aria-label="gt('commitRange.title')"
            >
              <h3>{{ gt("commitRange.title") }}</h3>
              <p class="commit-range-desc">{{ gt("commitRange.desc") }}</p>
              <p class="commit-range-desc commit-range-desc-hint">
                {{ gt("commitRange.searchHint") }}
              </p>

              <div
                v-if="commitRangeDialog.loading"
                class="git-tree-loading inline-detail-loading"
              >
                {{ gt("commitRange.loading") }}
              </div>
              <template v-else>
                <div class="commit-range-fields">
                  <div class="operation-field commit-range-field">
                    <span>{{ gt("commitRange.from") }}</span>
                    <div
                      class="commit-range-select"
                      :class="{ open: commitRangePicker === 'from' }"
                    >
                      <button
                        type="button"
                        class="commit-range-trigger"
                        :disabled="commitRangeDialog.submitting"
                        aria-haspopup="listbox"
                        :aria-expanded="commitRangePicker === 'from'"
                        @click.stop="
                          commitRangePicker === 'from'
                            ? closeCommitRangePicker()
                            : openCommitRangePicker('from')
                        "
                      >
                        <span class="commit-range-trigger-text">
                          <span
                            v-if="commitRangeDialog.fromHash"
                            class="commit-range-trigger-dot"
                            :style="{
                              background: commitRangeEndpointColor(
                                'from',
                                commitRangeDialog.fromHash,
                              ),
                            }"
                            aria-hidden="true"
                          ></span>
                          {{ commitRangeEndpointLabel(commitRangeDialog.fromHash) }}
                        </span>
                        <svg
                          viewBox="0 0 20 20"
                          aria-hidden="true"
                          class="commit-range-trigger-icon"
                        >
                          <path
                            d="M6 8.5 10 12.5l4-4"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.9"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                          />
                        </svg>
                      </button>
                      <Transition name="select-popover">
                        <div
                          v-if="commitRangePicker === 'from'"
                          class="searchable-select-popover commit-range-popover"
                          role="listbox"
                          @click.stop
                        >
                          <div class="searchable-select-search">
                            <span>⌕</span>
                            <input
                              ref="commitRangeSearchInputRef"
                              v-model="commitRangeSearch"
                              type="search"
                              :placeholder="gt('commitRange.searchPlaceholder')"
                              @keydown.esc.stop="closeCommitRangePicker"
                            />
                          </div>
                          <div
                            ref="commitRangeOptionListRef"
                            class="searchable-select-list commit-range-option-list"
                            @scroll="handleCommitRangeOptionScroll"
                          >
                            <button
                              v-for="commit in filteredCommitRangeOptions"
                              :key="`from-${commit.hash}`"
                              type="button"
                              class="commit-range-option"
                              :class="{
                                active:
                                  commitRangeDialog.fromHash === commit.hash,
                              }"
                              role="option"
                              :aria-selected="
                                commitRangeDialog.fromHash === commit.hash
                              "
                              :data-commit-range-hash="commit.hash"
                              :title="commit.subject"
                              @click="selectCommitRangeEndpoint('from', commit)"
                            >
                              <span class="commit-range-option-hash">
                                <span
                                  v-if="markColorOf(commit.hash)"
                                  class="commit-range-option-dot"
                                  :style="{ background: markColorOf(commit.hash) }"
                                  aria-hidden="true"
                                ></span>
                                {{ commit.shortHash }}
                              </span>
                              <span class="commit-range-option-subject">{{
                                commit.subject
                              }}</span>
                              <small class="commit-range-option-date">{{
                                commit.date
                              }}</small>
                            </button>
                            <div
                              v-if="commitRangeOptionsSearching && !filteredCommitRangeOptions.length"
                              class="searchable-select-empty"
                            >
                              {{ gt("commitRange.searching") }}
                            </div>
                            <div
                              v-else-if="!filteredCommitRangeOptions.length"
                              class="searchable-select-empty"
                            >
                              {{ gt("commitRange.empty") }}
                            </div>
                            <div
                              v-else-if="commitRangeSearchLoading"
                              class="commit-range-loading-more"
                            >
                              {{ gt("commitRange.searching") }}
                            </div>
                          </div>
                        </div>
                      </Transition>
                    </div>
                  </div>

                  <div class="operation-field commit-range-field">
                    <span>{{ gt("commitRange.to") }}</span>
                    <div
                      class="commit-range-select"
                      :class="{ open: commitRangePicker === 'to' }"
                    >
                      <button
                        type="button"
                        class="commit-range-trigger"
                        :disabled="commitRangeDialog.submitting"
                        aria-haspopup="listbox"
                        :aria-expanded="commitRangePicker === 'to'"
                        @click.stop="
                          commitRangePicker === 'to'
                            ? closeCommitRangePicker()
                            : openCommitRangePicker('to')
                        "
                      >
                        <span class="commit-range-trigger-text">
                          <span
                            v-if="commitRangeDialog.toHash"
                            class="commit-range-trigger-dot"
                            :style="{
                              background: commitRangeEndpointColor(
                                'to',
                                commitRangeDialog.toHash,
                              ),
                            }"
                            aria-hidden="true"
                          ></span>
                          {{ commitRangeEndpointLabel(commitRangeDialog.toHash) }}
                        </span>
                        <svg
                          viewBox="0 0 20 20"
                          aria-hidden="true"
                          class="commit-range-trigger-icon"
                        >
                          <path
                            d="M6 8.5 10 12.5l4-4"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.9"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                          />
                        </svg>
                      </button>
                      <Transition name="select-popover">
                        <div
                          v-if="commitRangePicker === 'to'"
                          class="searchable-select-popover commit-range-popover"
                          role="listbox"
                          @click.stop
                        >
                          <div class="searchable-select-search">
                            <span>⌕</span>
                            <input
                              ref="commitRangeSearchInputRef"
                              v-model="commitRangeSearch"
                              type="search"
                              :placeholder="gt('commitRange.searchPlaceholder')"
                              @keydown.esc.stop="closeCommitRangePicker"
                            />
                          </div>
                          <div
                            ref="commitRangeOptionListRef"
                            class="searchable-select-list commit-range-option-list"
                            @scroll="handleCommitRangeOptionScroll"
                          >
                            <button
                              v-for="commit in filteredCommitRangeOptions"
                              :key="`to-${commit.hash}`"
                              type="button"
                              class="commit-range-option"
                              :class="{
                                active: commitRangeDialog.toHash === commit.hash,
                              }"
                              role="option"
                              :aria-selected="
                                commitRangeDialog.toHash === commit.hash
                              "
                              :data-commit-range-hash="commit.hash"
                              :title="commit.subject"
                              @click="selectCommitRangeEndpoint('to', commit)"
                            >
                              <span class="commit-range-option-hash">
                                <span
                                  v-if="markColorOf(commit.hash)"
                                  class="commit-range-option-dot"
                                  :style="{ background: markColorOf(commit.hash) }"
                                  aria-hidden="true"
                                ></span>
                                {{ commit.shortHash }}
                              </span>
                              <span class="commit-range-option-subject">{{
                                commit.subject
                              }}</span>
                              <small class="commit-range-option-date">{{
                                commit.date
                              }}</small>
                            </button>
                            <div
                              v-if="commitRangeOptionsSearching && !filteredCommitRangeOptions.length"
                              class="searchable-select-empty"
                            >
                              {{ gt("commitRange.searching") }}
                            </div>
                            <div
                              v-else-if="!filteredCommitRangeOptions.length"
                              class="searchable-select-empty"
                            >
                              {{ gt("commitRange.empty") }}
                            </div>
                            <div
                              v-else-if="commitRangeSearchLoading"
                              class="commit-range-loading-more"
                            >
                              {{ gt("commitRange.searching") }}
                            </div>
                          </div>
                        </div>
                      </Transition>
                    </div>
                  </div>
                </div>

                <p class="commit-range-hint">
                  {{
                    gt("commitRange.hint", { count: commitRangeBufferCount })
                  }}
                </p>

                <pre
                  v-if="commitRangeDialog.message"
                  class="operation-message"
                  >{{ commitRangeDialog.message }}</pre
                >
              </template>

              <footer>
                <button
                  type="button"
                  @click="closeCommitRangeDialog"
                  :disabled="commitRangeDialog.submitting"
                >
                  {{ gt("dialogs.cancel") }}
                </button>
                <button
                  type="button"
                  class="primary"
                  :disabled="!canConfirmCommitRange"
                  @click="confirmCommitRange"
                >
                  {{
                    commitRangeDialog.submitting
                      ? gt("commitRange.loadingRange")
                      : gt("dialogs.confirm")
                  }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>
      </template>
    </section>
  </div>
</template>

<style scoped>
.git-tree-shell {
  display: flex;
  height: 100%;
  min-height: 0;
  border: none;
  border-radius: 0;
  overflow: hidden;
  background: #f3f3f3;
  color: #2d2d2d;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.git-tree-projects {
  width: 600px;
  max-width: 42%;
  flex-shrink: 0;
  background: #fff;
  border-right: 1px solid #d8d8d8;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.git-tree-blue-head {
  height: 74px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  background: #0b56b3;
  color: #fff;
  font-size: 30px;
  font-weight: 400;
}
.git-tree-blue-head strong {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  font-weight: 400;
}
.source-mark {
  font-size: 24px;
}
.git-tree-project-filter {
  display: grid;
  grid-template-columns: auto auto auto 1fr;
  gap: 6px;
  align-items: center;
  padding: 8px 10px;
  background: #eee;
  border-bottom: 1px solid #d5d5d5;
}
.git-tree-project-filter button,
.create-project-button {
  border: 0;
  border-radius: 5px;
  padding: 4px 8px;
  background: transparent;
  box-shadow: none;
  font-weight: 700;
  color: #333;
}
.git-tree-project-filter button.active {
  background: #ddd;
}
.project-title-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 0.7rem 0 0.55rem;
  height: 28px;
  border-radius: 999px;
  background: linear-gradient(
    135deg,
    rgba(184, 149, 106, 0.16),
    rgba(255, 255, 255, 0.78)
  );
  border: 1px solid rgba(184, 149, 106, 0.22);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.75);
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.project-title-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: linear-gradient(135deg, var(--primary), #d8b07f);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.12);
  flex: 0 0 auto;
}
.project-title-text {
  line-height: 1;
}
.create-project-button:disabled {
  opacity: 0.62;
  cursor: wait;
}
.create-project-button:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover, #8f6746);
}
.project-search,
.sidebar-filter {
  min-width: 0;
  height: 24px;
  display: flex;
  align-items: center;
  gap: 6px;
  border: 1px solid #bbb;
  border-radius: 8px;
  padding: 0 8px;
  background: #fff;
  color: #333;
}

.project-search,
.sidebar-filter,
.project-search input,
.sidebar-filter input {
  font-size: 13px;
}
.project-search input,
.sidebar-filter input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  background: transparent;
  font: inherit;
}
.git-tree-project-list {
  flex: 1;
  overflow: auto;
  font-size: 14px;
  padding: 0 0 30px 0;
}
.git-tree-project.active {
  background: #eaf3ff;
}
.git-tree-project.disabled {
  opacity: 0.5;
  cursor: not-allowed;
  filter: grayscale(0.4);
}
.git-tree-project.disabled .repo-icon {
  opacity: 0.6;
}
.repo-icon {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: #58afe1;
  color: #fff;
  display: grid;
  place-items: center;
  font-weight: 900;
  font-size: 20px;
}
.repo-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 800;
  letter-spacing: -0.02em;
}
.project-badges {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  justify-self: end;
}
.git-badge {
  padding: 4px 8px;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 700;
}
.git-tree-workspace {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
}
.git-tree-home {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 2rem;
  background:
    linear-gradient(
      135deg,
      rgba(255, 253, 249, 0.96),
      rgba(244, 238, 229, 0.9)
    ),
    radial-gradient(
      circle at 86% 18%,
      rgba(43, 109, 255, 0.08),
      transparent 22rem
    );
}
.git-tree-home-hero {
  position: relative;
  min-height: 20rem;
  display: grid;
  grid-template-columns: minmax(18rem, 0.95fr) minmax(24rem, 1.05fr);
  align-items: center;
  gap: 2rem;
  overflow: hidden;
  padding: 2.2rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 1.4rem;
  background:
    linear-gradient(
      135deg,
      rgba(255, 255, 255, 0.82),
      rgba(250, 245, 238, 0.72)
    ),
    linear-gradient(90deg, rgba(184, 149, 106, 0.12), rgba(43, 109, 255, 0.06));
  box-shadow: 0 1.2rem 3rem rgba(91, 74, 54, 0.12);
}
.git-tree-home-copy {
  position: relative;
  z-index: 2;
  min-width: 0;
}
.git-tree-home-kicker {
  display: inline-flex;
  align-items: center;
  height: 1.75rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary-hover, #8f6746);
  font-size: 12.5px;
  font-weight: 900;
}
.git-tree-home h2 {
  max-width: 34rem;
  margin: 0.9rem 0 0;
  color: var(--text-heading);
  font-size: 32px;
  font-weight: 900;
  line-height: 1;
  letter-spacing: 0;
}
.git-tree-home p {
  max-width: 31rem;
  margin: 1rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-lg);
  font-weight: 760;
  line-height: 1.65;
}
.git-tree-home-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.75rem;
  max-width: 38rem;
  margin-top: 1.7rem;
}
.git-tree-home-stats span {
  min-width: 0;
  display: grid;
  gap: 0.18rem;
  padding: 0.8rem 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.68);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.82);
}
.git-tree-home-stats b {
  color: var(--text-heading);
  font-size: 23px;
  font-weight: 900;
  line-height: 1;
}
.git-tree-home-stats small {
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.git-tree-home-visual {
  position: relative;
  min-height: 17rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 1.2rem;
  background:
    linear-gradient(180deg, rgba(47, 43, 38, 0.94), rgba(37, 35, 34, 0.94)),
    linear-gradient(135deg, rgba(43, 109, 255, 0.18), rgba(184, 149, 106, 0.12));
  box-shadow:
    0 1rem 2.4rem rgba(66, 56, 45, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
.home-graph-line {
  position: absolute;
  width: 0.18rem;
  border-radius: 999px;
  background: linear-gradient(180deg, #7ba4f7, #6bcf7f);
}
.home-graph-line-main {
  top: 2.8rem;
  bottom: 2.6rem;
  left: 4.8rem;
}
.home-graph-line-branch {
  top: 6.4rem;
  left: 4.8rem;
  width: 7.6rem;
  height: 5.8rem;
  border: solid #d4a84a;
  border-width: 0 0 0.18rem 0.18rem;
  border-radius: 0 0 0 1.4rem;
  background: transparent;
}
.home-graph-node {
  position: absolute;
  width: 0.82rem;
  height: 0.82rem;
  border: 2px solid rgba(255, 255, 255, 0.88);
  border-radius: 999px;
  box-shadow: 0 0 0 0.28rem rgba(255, 255, 255, 0.08);
}
.node-one {
  top: 2.55rem;
  left: 4.48rem;
  background: #7ba4f7;
}
.node-two {
  top: 6.18rem;
  left: 4.48rem;
  background: #6bcf7f;
}
.node-three {
  top: 10.95rem;
  left: 4.48rem;
  background: #d4a84a;
}
.node-four {
  top: 11.8rem;
  left: 11.98rem;
  background: #ef6f6f;
}
.home-commit-card {
  position: absolute;
  right: 1.3rem;
  left: 8.2rem;
  display: grid;
  gap: 0.38rem;
  padding: 0.95rem 1rem;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.08);
  color: #fffaf2;
  backdrop-filter: blur(10px);
}
.home-commit-card-one {
  top: 2.1rem;
}
.home-commit-card-two {
  bottom: 2.1rem;
  left: 13.2rem;
}
.home-commit-card em {
  width: max-content;
  max-width: 100%;
  overflow: hidden;
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  color: #d9c49f;
  font-style: normal;
  font-size: 11.5px;
  font-weight: 900;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.home-commit-card strong,
.home-commit-card small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.home-commit-card strong {
  font-size: var(--text-md);
}
.home-commit-card small {
  color: rgba(255, 250, 242, 0.62);
  font-size: var(--text-xs);
  font-weight: 800;
}
.git-tree-home-body {
  /* max-width: 58rem; */
  margin-top: 1.4rem;
}
.git-tree-home-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.8rem;
}
.git-tree-home-section-head strong {
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 900;
}
.git-tree-home-section-head span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
}
.git-tree-home-repos {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr));
  gap: 0.75rem;
  align-items: stretch;
}
.git-tree-home-repo {
  min-width: 0;
  min-height: 4.2rem;
  display: grid;
  grid-template-columns: 2.25rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.68rem;
  padding: 0.68rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.68);
  color: var(--text-heading);
  box-shadow: 0 0.5rem 1.4rem rgba(91, 74, 54, 0.06);
  text-align: left;
}
.git-tree-home-repo:hover:not(:disabled) {
  transform: none;
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(255, 249, 240, 0.92);
  box-shadow: 0 0.7rem 1.8rem rgba(91, 74, 54, 0.1);
}
.home-repo-icon {
  width: 2.4rem;
  height: 2.4rem;
  display: grid;
  place-items: center;
  border-radius: 0.78rem;
  background: linear-gradient(145deg, #caa97e, #9a7d58);
  color: #fff;
  font-size: 14px;
  font-weight: 900;
}
.git-tree-home-repo span:nth-child(2) {
  min-width: 0;
  display: grid;
  gap: 0.22rem;
}
.git-tree-home-repo strong,
.git-tree-home-repo small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.git-tree-home-repo strong {
  font-size: var(--text-md);
  font-weight: 900;
}
.git-tree-home-repo small {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 750;
}
.git-tree-home-repo b {
  color: var(--primary-hover, #8f6746);
  font-size: var(--text-sm);
  font-weight: 900;
}
.git-tree-home-empty {
  display: grid;
  gap: 0.35rem;
  padding: 1.1rem;
  border: 1px dashed rgba(184, 149, 106, 0.26);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.54);
  color: var(--text-secondary);
}
.git-tree-home-empty strong {
  color: var(--text-heading);
  font-weight: 900;
}
.git-tree-home-empty span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 760;
}
.git-tree-toolbar {
  height: 74px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 18px;
  border-bottom: 1px solid #bfbfbf;
  background: #eee;
}
.git-window-title {
  display: flex;
  align-items: center;
  min-width: 210px;
  position: relative;
  padding-left: 92px;
  font-size: 20px;
}
.git-window-title span {
  color: #555;
}
.git-tree-actions {
  display: flex;
  gap: 14px;
  align-items: center;
  overflow-x: auto;
}
.git-tree-actions button {
  border: 0;
  background: transparent;
  box-shadow: none;
  color: #0b67dc;
  font-size: 22px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  white-space: nowrap;
}
.git-tree-actions button:disabled {
  color: #9aa8bb;
  opacity: 0.8;
}
.git-tree-actions span {
  color: #666;
  font-size: 13px;
  font-weight: 700;
}
.git-tree-actions b {
  font-weight: 400;
  line-height: 1;
}
.git-tree-main {
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
}
.git-tree-shell.resizing,
.git-tree-main.resizing {
  cursor: col-resize;
  user-select: none;
}
.git-tree-content.resizing {
  cursor: row-resize;
  user-select: none;
}
.git-tree-project-resizer {
  width: 0.7rem;
  flex: 0 0 0.7rem;
  align-self: stretch;
  border: 0;
  border-right: 1px solid var(--border);
  border-left: 1px solid transparent;
  border-radius: 0;
  background: rgba(246, 241, 233, 0.5);
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
}
.git-tree-project-resizer:active {
  transform: translateY(0) scale(1);
}
.git-tree-project-resizer:hover,
.git-tree-shell.resizing .git-tree-project-resizer {
  background: rgba(184, 149, 106, 0.16);
  border-left-color: rgba(184, 149, 106, 0.35);
  border-right-color: rgba(184, 149, 106, 0.42);
}
.git-tree-nav-resizer {
  width: 7px;
  flex: 0 0 7px;
  align-self: stretch;
  border: 0;
  border-right: 1px solid #d8d8d8;
  border-left: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
}
.git-tree-nav-resizer:active {
  transform: translateY(0) scale(1);
}
.git-tree-nav-resizer:hover,
.git-tree-main.resizing .git-tree-nav-resizer {
  background: rgba(184, 149, 106, 0.14);
  border-left-color: rgba(184, 149, 106, 0.35);
  border-right-color: rgba(184, 149, 106, 0.35);
}
.git-nav-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 28px;
  color: #3d3d3d;
}
.git-nav-section b {
  color: #9a9a9a;
}
.git-nav-section span {
  padding-left: 28px;
  font-size: 17px;
  font-weight: 600;
}
.branch-sidebar-tools {
  position: sticky;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 5;
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 2.3rem;
  align-items: center;
  gap: 0.55rem;
  margin-top: auto;
  padding: 0.35rem 0 0.1rem;
  background: linear-gradient(
    180deg,
    rgba(239, 233, 224, 0),
    rgba(239, 233, 224, 0.96) 32%
  );
}

.sidebar-filter {
  min-width: 0;
  height: 24px;
  background: #d7d7d7;
}

.branch-jump-selected-button {
  position: relative;
  width: 2.3rem;
  height: 2.3rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 253, 249, 0.94);
  color: var(--primary-hover);
  box-shadow: 0 0.45rem 1.2rem rgba(66, 56, 45, 0.16);
  padding: 0;
  backdrop-filter: blur(8px);
}

.branch-jump-selected-button:hover:not(:disabled) {
  transform: none;
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(255, 249, 240, 0.98);
  color: var(--text-heading);
  box-shadow: 0 0.55rem 1.35rem rgba(66, 56, 45, 0.2);
}

.branch-jump-selected-button:disabled {
  cursor: not-allowed;
  opacity: 0.48;
}

.branch-jump-selected-icon {
  width: 1.22rem;
  height: 1.22rem;
}

.branch-jump-selected-tooltip {
  position: absolute;
  right: calc(100% + 0.5rem);
  top: 50%;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  padding: 0.32rem 0.56rem !important;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.5rem !important;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs) !important;
  font-weight: 750 !important;
  box-shadow: 0 0.45rem 1rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(-50%);
  transition:
    opacity 140ms ease,
    visibility 140ms ease;
}

.branch-jump-selected-button:hover .branch-jump-selected-tooltip,
.branch-jump-selected-button:focus-visible .branch-jump-selected-tooltip {
  opacity: 1;
  visibility: visible;
}
.git-tree-content {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.git-tree-filterbar {
  height: 42px;
  flex-shrink: 0;
  display: grid;
  grid-template-columns: 1fr 1.2fr 1fr 1fr 1fr;
  align-items: center;
  padding: 0 18px;
  border-bottom: 1px solid #d3d3d3;
  background: #f0f0f0;
  font-weight: 700;
}
.git-log-head,
.git-log-row {
  display: grid;
  grid-template-columns:
    var(--graph-width, 4.5rem) var(--log-desc-width, 16rem)
    var(--log-hash-width, 6.5rem) var(--log-author-width, 11rem)
    minmax(var(--log-date-width, 8rem), 1fr);
  align-items: center;
  column-gap: 0;
}
.git-log-head {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 32px;
  background: #fff;
  border-bottom: 1px solid #ddd;
  font-weight: 800;
}
.git-log-head > span,
.git-log-row > span {
  min-width: 0;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  padding: 0 12px;
}
.git-log-head > span {
  border-right: 1px solid #ddd;
}
.git-log-head > .log-head-graph {
  width: var(--graph-width, 4.5rem);
}
.git-log-head > .log-head-resizable {
  box-sizing: border-box;
}
.git-log-head > .log-head-date {
  border-right: none;
}
.git-log-row {
  width: max-content;
  min-width: 100%;
  min-height: 32px;
  height: 32px;
  border: 0;
  border-radius: 6px;
  background: #fff;
  box-shadow: none;
  text-align: left;
  font-size: 16px;
  padding: 0;
  margin-top: 0;
}
.git-log-row.active {
  background: #d7d7d7;
  font-weight: 800;
}
.graph-lines {
  position: relative;
  height: 100%;
  width: var(--graph-width, 4.5rem);
  min-width: var(--graph-width, 4.5rem);
  display: flex;
  align-items: stretch;
  padding-left: 0;
  overflow: visible;
}
.graph-svg {
  display: block;
  overflow: visible;
}
.graph-path {
  fill: none;
  stroke-width: 2.4;
  stroke-linecap: butt;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}
.graph-node {
  fill: #0068c9;
  stroke: #fff;
  stroke-width: 2.2;
  vector-effect: non-scaling-stroke;
}
.desc {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  height: 100%;
  background: #ffffff;
  display: flex;
  align-items: center;
  padding: 0 0.5rem;
}
.desc em {
  display: inline-block;
  margin-right: 4px;
  padding: 1px 5px;
  border: 1px solid #9ba6b1;
  border-radius: 4px;
  background: #e8edf2;
  font-style: normal;
}
.hash,
.author,
.date {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  height: 100%;
  background: #ffffff;
  display: flex;
  align-items: center;
  padding: 0 0.5rem;
}

.hash {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.git-detail-split {
  height: 42%;
  min-height: 260px;
  display: grid;
  grid-template-columns: var(--detail-file-width, 420px) 7px minmax(0, 1fr);
}
.git-file-list {
  display: flex;
  min-height: 0;
  overflow: hidden;
  flex-direction: column;
  border-right: 1px solid #d2d2d2;
  background: #fff;
}
.git-file-list-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 0.3rem 0.5rem;
}
.git-file-toolbar {
  height: 36px;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0 14px;
  background: #eee;
  border-bottom: 1px solid #d2d2d2;
  font-weight: 700;
}

.git-file-change-icon {
  width: 1.22rem;
  height: 1.22rem;
  min-width: 1.22rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.34rem;
  background: #f0b84f;
  color: #fff;
  font-size: 11px;
  font-weight: 900;
  line-height: 1;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.58) inset;
}

.git-file-change-icon.type-added {
  background: #49a461;
}

.git-file-change-icon.type-deleted {
  background: #d85045;
}

.git-file-change-icon.type-renamed,
.git-file-change-icon.type-copied {
  background: #7b5aa6;
}

.git-file-change-icon.type-conflict,
.git-file-change-icon.type-unknown {
  background: #d99a46;
}

.git-file-change-icon.type-modified {
  background: #f0b84f;
}

.git-file-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-badge {
  display: inline-flex;
  min-width: 23px;
  height: 18px;
  border-radius: 5px;
  background: linear-gradient(135deg, #d9a65b, var(--primary));
  color: #fff;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  padding: 0 5px;
}
.git-commit-card {
  flex: 0 0 auto;
  display: grid;
  grid-template-rows: auto 1fr;
  padding: 18px 28px;
  border-top: 1px solid #d2d2d2;
  overflow: hidden;
  transition:
    grid-template-rows 240ms ease,
    padding 240ms ease;
}
.git-commit-card.collapsed {
  grid-template-rows: auto 0fr;
  padding-bottom: 18px;
}
.git-commit-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-height: 0;
}
.git-commit-card h3 {
  flex: 1;
  min-width: 0;
  margin: 0 0 18px;
  font-size: 18px;
  display: -webkit-box;
  overflow: hidden;
  text-overflow: ellipsis;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  white-space: normal;
}
.git-commit-card.collapsed h3 {
  margin-bottom: 0;
}
.commit-card-toggle {
  flex: 0 0 1.85rem;
  width: 1.85rem;
  min-width: 1.85rem;
  height: 1.85rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid #d2d2d2;
  border-radius: 999px;
  background: #fff;
  box-shadow: none;
  padding: 0;
  color: #666;
  line-height: 1;
  transform-origin: center;
  transition:
    background 180ms ease,
    color 180ms ease,
    border-color 180ms ease,
    transform 220ms ease;
}
.commit-card-toggle:hover {
  background: #f3f3f3;
  transform: scale(1.04);
}
.commit-card-toggle-icon {
  width: 1rem;
  height: 1rem;
  transition: transform 220ms ease;
}
.commit-card-toggle.expanded .commit-card-toggle-icon {
  transform: rotate(180deg);
}
.git-commit-card-body-wrap {
  min-height: 0;
  overflow: hidden;
  opacity: 0;
  transition: opacity 180ms ease;
  max-height: 200px;
  overflow-y: auto;
}
.git-commit-card-body-wrap.expanded {
  opacity: 1;
  transition-delay: 60ms;
}
.git-commit-card-body {
  min-height: 0;
  overflow: hidden;
}
.git-commit-card p {
  margin: 8px 0;
  overflow: visible;
  overflow-wrap: anywhere;
  text-overflow: clip;
  white-space: normal;
  word-break: break-word;
}
.git-diff-view {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: #fff;
}
.git-diff-view header {
  height: 42px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  background: #eee;
  border-bottom: 1px solid #ddd;
}
.git-diff-view pre {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  padding: 18px 22px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  line-height: 1.55;
  background: linear-gradient(90deg, #f5f5f5 0 54px, #fff 54px);
  color: #111;
  white-space: pre;
}
.git-tree-loading,
.git-tree-error,
.git-tree-empty {
  margin: auto;
  padding: 24px;
  color: #777;
  text-align: center;
  font-weight: 700;
}
.git-tree-error {
  color: #b43b2f;
}
.git-tree-loading-screen {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 2rem;
  background:
    radial-gradient(
      circle at 50% 20%,
      rgba(184, 149, 106, 0.12),
      transparent 35%
    ),
    linear-gradient(
      180deg,
      rgba(255, 255, 255, 0.86),
      rgba(247, 241, 232, 0.82)
    );
  backdrop-filter: blur(8px);
  z-index: 100;
}
.git-tree-loading-card {
  position: relative;
  width: min(32rem, 92%);
  padding: 1.6rem 1.8rem 1.4rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.4rem;
  background: rgba(255, 255, 255, 0.84);
  box-shadow: 0 1.1rem 2.8rem rgba(128, 102, 73, 0.12);
  text-align: center;
}
.git-tree-loading-close-icon {
  position: absolute;
  top: 0.45rem;
  right: 0.45rem;
  width: 1.75rem;
  height: 1.75rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}
.git-tree-loading-close-icon:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}
.git-tree-loading-close-icon:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
.git-tree-loading-spinner {
  width: 2.7rem;
  height: 2.7rem;
  margin: 0 auto 0.9rem;
  border: 3px solid rgba(184, 149, 106, 0.18);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: gitTreeSpin 0.9s linear infinite;
}
.git-tree-loading-card strong {
  display: block;
  color: var(--text-heading);
  font-size: 17px;
  font-weight: 800;
  letter-spacing: -0.01em;
}
.git-tree-loading-card p {
  margin: 0.45rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}
.git-tree-loading-skeleton {
  display: grid;
  gap: 0.65rem;
  margin-top: 1.2rem;
}
.git-tree-loading-skeleton span {
  height: 0.78rem;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0.12),
    rgba(184, 149, 106, 0.28),
    rgba(184, 149, 106, 0.12)
  );
  background-size: 200% 100%;
  animation: gitTreeShimmer 1.4s ease-in-out infinite;
}
.git-tree-loading-skeleton span:nth-child(1) {
  width: 68%;
}
.git-tree-loading-skeleton span:nth-child(2) {
  width: 88%;
}
.git-tree-loading-skeleton span:nth-child(3) {
  width: 76%;
}
.git-tree-loading-skeleton span:nth-child(4) {
  width: 54%;
}

.git-tree-operation-modal-overlay,
.git-tree-error-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  padding: 2rem;
  background: rgba(42, 34, 28, 0.42);
  backdrop-filter: blur(8px);
}

.git-tree-operation-modal {
  position: relative;
  width: min(38rem, 92vw);
  max-height: 82vh;
  min-height: 35rem;
  overflow: auto;
  padding: 1.25rem 1.35rem 4.5rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.15rem;
  background: rgba(255, 253, 249, 0.96);
  box-shadow: var(--shadow-modal);
  color: var(--text);
}

.git-tree-operation-modal.push-modal {
  width: min(52rem, 94vw);
}

.git-tree-operation-modal.merge-modal {
  width: min(52rem, 94vw);
}

.git-tree-operation-modal.branch-manage-modal {
  width: min(48rem, 94vw);
}

.branch-manage-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1rem;
}

.branch-manage-header h3 {
  margin: 0;
}

.branch-manage-tabs {
  display: inline-flex;
  gap: 0.25rem;
  padding: 0.25rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.75rem;
  background: rgba(246, 241, 233, 0.72);
}

.branch-manage-tabs button {
  min-width: 7rem;
  height: 2rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-weight: 850;
  padding: 0;
}

.branch-manage-tabs button:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
}

.branch-manage-tabs button.active {
  background: rgba(255, 255, 255, 0.92);
  color: #2b6dff;
  box-shadow: 0 0.25rem 0.7rem rgba(128, 102, 73, 0.08);
}

.branch-manage-create-field {
  grid-template-columns: 5.2rem minmax(0, 1fr);
  margin-top: 0.6rem;
}

.branch-manage-create-field input {
  width: 100%;
}

.branch-manage-hint {
  margin: -0.15rem 0 0.65rem 5.75rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.branch-manage-check-row {
  display: flex;
  align-items: center;
  margin: 0.25rem 0 0.4rem 5.75rem;
}

.branch-manage-check-row label {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.branch-manage-check-row input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b6dff;
}

.branch-manage-delete-title {
  margin: 0.2rem 0 0.65rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 850;
}

.branch-manage-delete-list {
  max-height: 17rem;
  overflow: auto;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.76);
}

.branch-manage-delete-row {
  display: grid;
  grid-template-columns: 2rem minmax(0, 1fr) 4rem;
  align-items: center;
  gap: 0.4rem;
  min-height: 2rem;
  padding: 0 0.65rem;
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 750;
}

.branch-manage-delete-row:hover {
  background: rgba(184, 149, 106, 0.1);
}

/* 当前分支不可删除：勾选框禁用并压暗，hover 不给高亮 */
.branch-manage-delete-row.is-protected {
  cursor: not-allowed;
  opacity: 0.62;
}

.branch-manage-delete-row.is-protected:hover {
  background: transparent;
}

.branch-manage-delete-row input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b6dff;
}

.branch-manage-delete-name,
.branch-manage-delete-type {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.branch-manage-delete-type {
  color: var(--text-muted);
  text-align: right;
}

.branch-manage-delete-summary {
  margin-top: 0.65rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.branch-delete-confirm-modal {
  width: min(32rem, 94vw);
}

.branch-delete-confirm-modal.blocked {
  border-color: rgba(185, 67, 53, 0.3);
}

.branch-delete-confirm-list {
  display: grid;
  gap: 0.4rem;
}

.branch-delete-confirm-list-title {
  color: var(--text-heading);
  font-size: var(--text-xs);
  font-weight: 800;
}

/* 复用分支管理弹窗的列表样式，但这里没有勾选框，只展示名称与类型 */
.branch-delete-confirm-list-body {
  max-height: 11rem;
}

.branch-delete-confirm-row {
  grid-template-columns: minmax(0, 1fr) 4rem;
  padding: 0 0.65rem 0 0.85rem;
  cursor: default;
}

.branch-delete-blocked-message {
  border-color: rgba(185, 67, 53, 0.28);
  background: rgba(255, 239, 236, 0.92);
  color: #a33722;
  font-family: var(--font-ui);
  font-weight: 800;
}

.branch-delete-confirm-desc {
  margin: 0 0 0.85rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
  line-height: 1.55;
}

.branch-delete-confirm-checks {
  display: grid;
  gap: 0.65rem;
  margin-top: 0.95rem;
}

.branch-delete-confirm-checks label {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.branch-delete-confirm-checks input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b6dff;
}

.merge-operation-tabs {
  display: inline-flex;
  gap: 0.25rem;
  margin: -0.25rem 0 1rem;
  padding: 0.25rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.75rem;
  background: rgba(246, 241, 233, 0.72);
}

.merge-operation-tabs button {
  min-width: 7rem;
  height: 2rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-weight: 850;
  padding: 0;
}

.merge-operation-tabs button:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
}

.merge-operation-tabs button.active {
  background: rgba(255, 255, 255, 0.92);
  color: #2b6dff;
  box-shadow: 0 0.25rem 0.7rem rgba(128, 102, 73, 0.08);
}

.merge-version-title {
  margin: 0 0 0.65rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 850;
}

.merge-version-hash-search {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.45rem;
  margin: -0.05rem 0 0.55rem;
}

.merge-version-hash-search-icon {
  padding: 0 !important;
  color: var(--text-muted);
  font-size: 16px !important;
  line-height: 1;
}

.merge-version-hash-search input {
  min-width: 0;
  height: 1.9rem;
  padding: 0 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
  outline: none;
  box-shadow: inset 1px 1px 4px rgba(168, 150, 130, 0.12);
}

.merge-version-hash-search input:focus {
  border-color: rgba(43, 109, 255, 0.38);
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 0 0 2px rgba(43, 109, 255, 0.08);
}

.merge-version-hash-search input:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.merge-version-hash-search-btn {
  height: 1.9rem;
  min-width: 6rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(43, 109, 255, 0.35);
  border-radius: 0.55rem;
  background: #2b6dff;
  color: #fff;
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 850;
}

.merge-version-hash-search-btn:hover:not(:disabled) {
  transform: none;
  box-shadow: 0 0.3rem 0.7rem rgba(43, 109, 255, 0.16);
}

.merge-version-hash-search-btn:disabled {
  cursor: wait;
  opacity: 0.58;
}

.merge-version-branch-filter {
  position: relative;
  display: flex;
  align-items: center;
  margin: -0.05rem 0 0.55rem;
}

.merge-version-branch-filter .filterbar-dropdown {
  max-width: min(18rem, 100%);
}

.merge-version-branch-filter .filterbar-dropdown:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.merge-version-branch-menu {
  min-width: 18rem;
  max-width: min(28rem, calc(100vw - 3rem));
}

.merge-version-commit-list {
  max-height: 22rem;
  overflow: auto;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.76);
  margin-bottom: 0.65rem;
}

.merge-version-commit-row {
  width: 100%;
  min-height: 2.2rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 6rem minmax(9rem, 12rem);
  gap: 0.75rem;
  align-items: center;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  font-size: var(--text-sm);
  text-align: left;
  cursor: default;
}

.merge-version-commit-row:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  box-shadow: none;
}

.merge-version-commit-row.active {
  background: rgba(43, 109, 255, 0.12);
  color: var(--text-heading);
  font-weight: 850;
}

.merge-version-commit-subject,
.merge-version-commit-hash,
.merge-version-commit-author {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.merge-version-commit-subject em {
  display: inline-block;
  margin-right: 0.25rem;
  padding: 0.05rem 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-secondary);
  font-style: normal;
  font-size: 11.5px;
}

.merge-version-commit-hash {
  color: var(--text-muted);
  font-family: var(--font-mono);
}

.merge-version-target-row {
  margin-top: 0.85rem;
}

.git-tree-operation-modal h3 {
  margin: 0 0 1rem;
  color: var(--text-heading);
  font-size: var(--text-xl);
  font-weight: 850;
  letter-spacing: -0.03em;
}

/* 弹窗标题行：标题 + 右上角关闭（关闭同时结束正在进行的拉取任务） */
.operation-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.operation-modal-head h3 {
  flex: 1;
  min-width: 0;
}

.operation-modal-close-button {
  position: absolute;
  top: 0.55rem;
  right: 0.6rem;
  width: 1.85rem;
  height: 1.85rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}

.operation-modal-close-button:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.operation-modal-close-button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.operation-field {
  display: grid;
  grid-template-columns: 7.5rem minmax(0, 1fr);
  align-items: center;
  gap: 0.55rem;
  margin-bottom: 0.65rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.operation-field-inline {
  grid-template-columns: auto 8rem minmax(0, 1fr);
}

.operation-field select,
.operation-field input,
.operation-url {
  min-width: 0;
  height: 2rem;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.76);
  color: var(--text-heading);
  font: inherit;
  font-weight: 750;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72);
}

.searchable-select-field {
  align-items: flex-start;
}

.searchable-select-field > span {
  padding-top: 0.4rem;
}

.operation-url {
  display: block;
  width: 70%;
  margin: -0.25rem 0 0.75rem 8.05rem;
  color: var(--text-muted);
  background: rgba(246, 241, 233, 0.48);
}

.operation-field-inline .operation-url {
  margin: 0;
}

/* .searchable-select-field {
  align-items: start;
} */

.searchable-select {
  position: relative;
  min-width: 0;
}

.searchable-select.disabled {
  pointer-events: none;
}

.searchable-select-trigger {
  width: 100%;
  min-width: 0;
  min-height: 2.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
  padding: 0 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.72rem;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.92),
    rgba(249, 244, 236, 0.92)
  );
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 850;
  text-align: left;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.82),
    0 0.15rem 0.45rem rgba(128, 102, 73, 0.06);
}

.searchable-select-trigger:hover:not(:disabled),
.searchable-select.open .searchable-select-trigger {
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(
    180deg,
    rgba(255, 249, 240, 0.98),
    rgba(255, 255, 255, 0.96)
  );
  color: var(--primary-hover);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.92),
    0 0.3rem 0.7rem rgba(128, 102, 73, 0.1);
}

.searchable-select-trigger:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.searchable-select-trigger-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.searchable-select-trigger-icon {
  width: 0.82rem;
  height: 0.82rem;
  flex: 0 0 auto;
  color: var(--text-muted);
  transition: transform 160ms ease;
}

.searchable-select.open .searchable-select-trigger-icon {
  transform: rotate(180deg);
}

.searchable-select-popover {
  position: absolute;
  top: calc(100% + 0.38rem);
  left: 0;
  right: 0;
  z-index: 60;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.9rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 1rem 2.4rem rgba(66, 56, 45, 0.16);
  backdrop-filter: blur(14px);
}

.searchable-select-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.65rem 0.75rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
  background: rgba(246, 241, 233, 0.78);
}

.searchable-select-search span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
}

.searchable-select-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  border-bottom: 1px solid #ded7d7;
  border-radius: 0;
  outline: none;
  background: transparent;
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
  box-shadow: none;
}

.searchable-select-search input::placeholder {
  color: var(--text-muted);
}

.searchable-select-list {
  max-height: 13rem;
  overflow: auto;
  padding: 0.35rem;
}

.searchable-select-option {
  width: 100%;
  min-height: 2.15rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.55rem;
  padding: 0 0.75rem;
  border: 0;
  border-radius: 0.7rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 760;
  text-align: left;
}

.searchable-select-option:hover:not(:disabled),
.searchable-select-option.active {
  transform: none;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
  box-shadow: none;
}

.searchable-select-option-main {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.searchable-select-option small {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
  white-space: nowrap;
}

.searchable-select-empty {
  padding: 0.9rem 0.8rem 1rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  text-align: center;
}

.select-popover-enter-active,
.select-popover-leave-active {
  transition:
    opacity 140ms ease,
    transform 140ms ease;
}

.select-popover-enter-from,
.select-popover-leave-to {
  opacity: 0;
  transform: translateY(-0.25rem) scale(0.98);
}

.select-popover-enter-to,
.select-popover-leave-from {
  opacity: 1;
  transform: translateY(0) scale(1);
}

.operation-readonly-row {
  display: grid;
  grid-template-columns: 7.5rem minmax(0, 1fr);
  gap: 0.55rem;
  margin: 0.2rem 0 1rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
}

.operation-readonly-row b {
  color: var(--text-heading);
}

.operation-message {
  margin: 0.8rem 0 0;
  padding: 0.75rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.75rem;
  background: rgba(246, 241, 233, 0.68);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 100px;
  overflow-y: auto;
}

.merge-error-hint {
  margin: 0.48rem 0 0;
  padding: 0.55rem 0.75rem;
  border: 1px solid rgba(216, 67, 21, 0.34);
  border-radius: 0.55rem;
  background: rgba(255, 239, 236, 0.92);
  color: #a33722;
  font-size: var(--text-sm);
  font-weight: 800;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.push-branch-box {
  margin-top: 0.85rem;
  padding: 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.42);
}

.push-branch-box > b {
  display: block;
  margin-bottom: 0.65rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
}

.push-branch-table {
  max-height: 20rem;
  overflow: auto;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.65rem;
  background: rgba(255, 255, 255, 0.76);
}

.push-branch-head,
.push-branch-row {
  display: grid;
  grid-template-columns: 4rem minmax(10rem, 1fr) minmax(10rem, 1fr) 6.5rem;
  align-items: center;
  min-width: 40rem;
}

.push-branch-head {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 2rem;
  background: rgba(246, 241, 233, 0.96);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 850;
}

.push-branch-head span,
.push-branch-row span {
  min-width: 0;
  overflow: hidden;
  padding: 0 0.65rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.push-branch-row {
  width: 100%;
  height: 2rem;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  font-size: var(--text-sm);
  text-align: left;
  cursor: default;
  padding: 0;
}

.push-branch-row:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  box-shadow: none;
}

.push-branch-row.active {
  background: rgba(43, 109, 255, 0.12);
  color: var(--text-heading);
  font-weight: 800;
}

.push-branch-row input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b6dff;
}

.push-branch-tracking-status {
  justify-self: start;
  width: fit-content;
  max-width: calc(100% - 1.3rem);
  min-height: 1.35rem;
  display: inline-flex !important;
  align-items: center;
  justify-content: center;
  padding: 0 0.5rem !important;
  border-radius: 999px;
  color: var(--text-heading);
  font-weight: 850;
  margin-left: 0.5rem;
}

.push-branch-tracking-status.loading {
  color: var(--text-muted);
}

.push-branch-tracking-status.untracked {
  border: 1px solid rgba(185, 67, 53, 0.28);
  background: rgba(185, 67, 53, 0.1);
  color: #b94335;
}

.push-branch-row.active .push-branch-tracking-status.untracked {
  border-color: rgba(185, 67, 53, 0.36);
  background: rgba(185, 67, 53, 0.14);
  color: #a33722;
}

.git-tree-operation-modal footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  margin-top: 1.15rem;
  position: absolute;
  width: calc(100% - 1.35 * 2rem);
  bottom: 20px;
}

.git-tree-operation-modal footer button {
  min-width: 5.2rem;
  height: 2.2rem;
  padding: 0 1rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.65rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-secondary);
  font-weight: 850;
  box-shadow: none;
}

.git-tree-operation-modal footer button:hover:not(:disabled, .primary) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.25);
}
.git-tree-operation-modal footer button.primary:hover:not(:disabled) {
  transform: none;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.25);
}

.git-tree-operation-modal footer button.primary {
  border-color: rgba(43, 109, 255, 0.35);
  background: #2b6dff;
  color: #fff;
}

.git-tree-operation-modal footer button:disabled {
  opacity: 0.58;
  /* cursor: wait; */
}

.git-tree-error-modal {
  position: relative;
  width: min(36rem, 92vw);
  max-height: 80vh;
  overflow: auto;
  padding: 1.4rem 1.5rem 1.2rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.2rem;
  background: var(--surface);
  box-shadow: var(--shadow-modal);
}

.git-tree-error-modal h3 {
  margin: 0 0 0.6rem;
  color: var(--text-heading);
  font-size: var(--text-xl);
}

.git-tree-error-modal-desc {
  margin: 0 0 1rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.6;
}

.git-tree-error-modal-command,
.git-tree-error-modal-output {
  margin-bottom: 0.9rem;
}

.git-tree-error-modal-command strong,
.git-tree-error-modal-output strong {
  display: block;
  margin-bottom: 0.35rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.git-tree-error-modal code,
.git-tree-error-modal pre {
  display: block;
  margin: 0;
  padding: 0.8rem 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.8rem;
  background: rgba(246, 241, 233, 0.82);
  color: #8a3b2f;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
}

.git-tree-error-modal-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 1rem;
}

.git-tree-error-modal-close-icon {
  position: absolute;
  top: 0.6rem;
  right: 0.6rem;
  width: 1.75rem;
  height: 1.75rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}

.git-tree-error-modal-close-icon:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.git-tree-error-modal-close-icon:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.git-tree-error-modal-close {
  padding: 0.45rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-secondary);
  box-shadow: none;
}

.git-tree-fetch-loading-overlay,
.git-tree-branch-switch-loading {
  position: fixed;
  inset: 0;
  z-index: 190;
  display: grid;
  place-items: center;
  padding: 2rem;
  background: rgba(42, 34, 28, 0.22);
  backdrop-filter: blur(6px);
}

.git-tree-fetch-loading-card,
.git-tree-branch-switch-loading-card {
  position: relative;
  width: min(18rem, 90vw);
  padding: 1.2rem 1.25rem 1rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1rem;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: var(--shadow-modal);
  text-align: center;
}

.git-tree-branch-switch-close-icon {
  position: absolute;
  top: 0.45rem;
  right: 0.45rem;
  width: 1.75rem;
  height: 1.75rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}

.git-tree-branch-switch-close-icon:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.git-tree-branch-switch-close-icon:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.git-tree-fetch-icon-close-button {
  position: absolute;
  top: 0.45rem;
  right: 0.45rem;
  width: 1.75rem;
  height: 1.75rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}

.git-tree-fetch-icon-close-button:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.git-tree-fetch-icon-close-button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.git-tree-fetch-loading-card strong,
.git-tree-branch-switch-loading-card strong {
  display: block;
  margin-top: 0.7rem;
  color: var(--text-heading);
  font-size: var(--text-md);
}

.git-tree-fetch-loading-card p,
.git-tree-branch-switch-loading-card p {
  margin: 0.35rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.git-tree-fetch-close-button {
  min-width: 4.8rem;
  height: 2rem;
  margin-top: 0.9rem;
  border: 1px solid rgba(185, 67, 53, 0.24);
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.88);
  color: #b94335;
  box-shadow: none;
  font-weight: 850;
  padding: 0;
}

.git-tree-fetch-close-button:hover {
  transform: none;
  background: rgba(185, 67, 53, 0.08);
  box-shadow: none;
}

.git-tree-fetch-loading-card.status-success {
  border-color: rgba(72, 160, 96, 0.24);
}

.git-tree-fetch-loading-card.status-error {
  border-color: rgba(185, 67, 53, 0.24);
}

.git-tree-fetch-success-icon,
.git-tree-fetch-error-icon {
  width: 2.7rem;
  height: 2.7rem;
  margin: 0 auto 0.9rem;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 21px;
  font-weight: 900;
}

.git-tree-fetch-success-icon {
  background: rgba(72, 160, 96, 0.12);
  color: #2f8a4a;
}

.git-tree-fetch-error-icon {
  background: rgba(185, 67, 53, 0.12);
  color: #b94335;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 180ms ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

/* 8-forge-ai warm theme refinement */
.git-tree-shell {
  border: none;
  border-radius: 0;
  background: linear-gradient(
    180deg,
    rgba(255, 253, 249, 0.98),
    rgba(248, 244, 237, 0.96)
  );
  color: var(--text);
  font-family: var(--font-ui);
  box-shadow: none;
}

.git-tree-projects {
  width: 25.5rem;
  max-width: none;
  border-right: 0;
  background: rgba(253, 252, 250, 0.88);
}

.git-tree-blue-head {
  height: 3.5rem;
  justify-content: flex-start;
  padding: 0 1rem;
  background:
    radial-gradient(
      circle at 16% 0%,
      rgba(255, 255, 255, 0.45),
      transparent 10rem
    ),
    linear-gradient(135deg, rgba(184, 149, 106, 0.96), rgba(143, 103, 70, 0.94));
  color: #fffaf2;
  font-size: 20px;
  letter-spacing: -0.03em;
}

.git-tree-blue-head strong {
  gap: 0.42rem;
  font-weight: 800;
}

.source-mark {
  display: inline-grid;
  width: 1.6rem;
  height: 1.6rem;
  place-items: center;
  border-radius: 0.6rem;
  background: rgba(255, 255, 255, 0.18);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28);
  font-size: 16px;
}

.git-tree-project-filter {
  display: flex;
  gap: 0.3rem;
  padding: 0.5rem 0.7rem;
  background: rgba(246, 241, 233, 0.82);
  border-bottom-color: var(--border);
}

.git-tree-project-filter button,
.create-project-button {
  flex-shrink: 0;
  padding: 0.3rem 0.5rem;
  border-radius: 999px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 800;
}

.git-tree-project-filter button.active {
  background: var(--surface);
  color: var(--text-heading);
  box-shadow: var(--shadow-raised-sm);
}

.project-search,
.sidebar-filter {
  height: 1.95rem;
  border-color: rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-muted);
  box-shadow:
    inset 2px 2px 7px rgba(168, 150, 130, 0.14),
    inset -2px -2px 7px rgba(255, 255, 255, 0.82);
}

.git-tree-project {
  width: 100%;
  display: grid;
  align-items: center;
  border: 0;
  border-bottom: 1px solid #e3e3e3;
  border-radius: 0;
  box-shadow: none;
  text-align: left;
  min-height: 3.5rem;
  grid-template-columns: 2.55rem minmax(0, 1fr) auto;
  padding: 0 0.8rem 0 0.95rem;
  gap: 0.6rem;
  border-bottom-color: rgba(158, 142, 122, 0.14);
  background: transparent;
  color: var(--text);
  transition:
    background var(--transition-normal),
    box-shadow var(--transition-normal),
    color var(--transition-normal);
}

.git-tree-project:hover:not(:disabled) {
  transform: none;
  color: var(--text-heading);
  background: rgba(184, 149, 106, 0.08);
  box-shadow: inset 0 0 0 1px rgba(184, 149, 106, 0.12);
}

.git-tree-project.disabled {
  opacity: 0.45;
  cursor: not-allowed;
  filter: grayscale(0.5);
}

.git-tree-project.disabled .repo-icon {
  opacity: 0.55;
}

.git-tree-project.active {
  background: linear-gradient(
    135deg,
    rgba(255, 250, 241, 0.98),
    rgba(246, 234, 216, 0.92)
  );
  box-shadow:
    inset 0.22rem 0 0 var(--primary),
    inset 0 0 0 1px rgba(184, 149, 106, 0.2);
}

.repo-icon {
  width: 2.55rem;
  height: 2.55rem;
  background: linear-gradient(145deg, #caa97e, #9a7d58);
  box-shadow:
    0 0.4rem 0.85rem rgba(154, 125, 88, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.32);
  font-size: 14.5px;
}

.git-badge,
.desc em {
  border-color: rgba(184, 149, 106, 0.32);
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-secondary);
  border-radius: 999px;
  font-size: 11.5px;
}

.git-badge {
  background: var(--surface);
  color: var(--primary-hover);
}

.git-tree-workspace {
  background: rgba(253, 252, 250, 0.72);
}

.git-tree-toolbar {
  height: 4.35rem;
  padding: 0 1.05rem;
  border-bottom-color: var(--border);
  background: linear-gradient(
    180deg,
    rgba(255, 253, 249, 0.96),
    rgba(247, 241, 233, 0.92)
  );
}

.git-window-title {
  min-width: 12rem;
  padding-left: 0;
  color: var(--text-heading);
  font-size: var(--text-xl);
  letter-spacing: -0.03em;
}

.git-window-title strong {
  max-width: 230px;
}

.git-window-title span {
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.git-tree-actions {
  gap: 0.35rem;
}

.git-tree-actions button {
  position: relative;
  min-width: 3.75rem;
  padding: 0.4rem 0.45rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  color: var(--primary-hover);
  background: transparent;
  font-size: 20.5px;
}

.action-count-badge {
  position: absolute;
  top: 0.12rem;
  right: 0.14rem;
  z-index: 2;
  min-width: 1rem;
  height: 1rem;
  padding: 0 0.22rem;
  border-radius: 999px;
  background: #2b6dff;
  color: #fff;
  font-size: 10px;
  font-weight: 800;
  line-height: 1rem;
  text-align: center;
  box-shadow: 0 0.08rem 0.25rem rgba(43, 109, 255, 0.25);
  pointer-events: none;
}

.git-tree-actions button:hover:not(:disabled) {
  transform: none;
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  box-shadow: none;
}

.git-tree-actions span {
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.git-tree-nav {
  position: relative;
  flex-shrink: 0;
  overflow: hidden;
  width: 20.5rem;
  padding: 0;
  border-right: 1px solid var(--border);
  background: linear-gradient(
    180deg,
    rgba(244, 238, 229, 0.88),
    rgba(235, 228, 218, 0.82)
  );
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.git-tree-workspace-nav {
  flex: 0 0 auto;
  margin: 0;
  padding: 0.9rem 0.8rem 0.75rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.2);
  background: rgba(244, 238, 229, 0.96);
  box-shadow: 0 0.35rem 0.8rem rgba(66, 56, 45, 0.08);
  position: relative;
  z-index: 2;
}

.git-tree-nav-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 0.9rem 0.8rem;
}

.git-nav-section {
  gap: 0.52rem;
  margin-bottom: 1.35rem;
  color: var(--text-secondary);
}

.git-nav-section b {
  color: var(--text-faint);
  font-size: var(--text-sm);
  letter-spacing: 0.02em;
}

.git-nav-section span {
  padding: 0.38rem 0.6rem 0.38rem 1.6rem;
  border-radius: 0.8rem;
  font-size: var(--text-md);
  font-weight: 750;
}

.branch-prefix {
  display: inline-flex;
  width: 1.2rem;
  padding: 0 !important;
  color: var(--primary);
  font-size: 1.05em;
  font-weight: 900;
  line-height: 1;
}

.branch-leaf {
  display: flex;
  align-items: center;
  min-width: 9rem;
}

.branch-name-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  padding: 0 !important;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.branch-panel {
  gap: 0.42rem;
  margin-bottom: 0.9rem;
  padding: 0.38rem 0.28rem 0.5rem;
  border-radius: 1rem;
  background: rgba(255, 255, 255, 0.24);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.36),
    inset 0 -1px 0 rgba(158, 142, 122, 0.08);
}

.branch-tree {
  display: grid;
  gap: 0.12rem;
  min-width: 0;
}

.branch-node {
  min-width: 0;
}

.branch-folder {
  width: 100%;
  min-width: 0;
  height: 2rem;
  display: flex;
  align-items: center;
  gap: 0.2rem;
  border: 1px solid transparent;
  border-radius: 0.75rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  line-height: 1.1;
  overflow: hidden;
}

.branch-folder {
  font-weight: 850;
  color: var(--text-heading);
}

.branch-leaf {
  font-weight: 720;
}

.branch-prefix {
  flex: 0 0 1.15rem;
  width: 1.15rem;
  min-width: 1.15rem;
  justify-content: center;
  padding: 0 !important;
  color: var(--primary);
  font-size: 15px;
  font-weight: 900;
}

.branch-children > .branch-tree {
  padding-top: 0.08rem;
}

.branch-tree-remote .branch-folder .branch-prefix,
.branch-tree-remote .branch-leaf .branch-prefix {
  color: #9a7d58;
}

.remote-branches {
  background: rgba(255, 255, 255, 0.18);
}

.stash-section {
  margin-top: 0.1rem;
  margin-bottom: 0.75rem;
  padding: 0 0.45rem;
}

.stash-item {
  width: 100%;
  min-height: 1.85rem;
  display: block;
  overflow: hidden;
  padding: 0.32rem 0.7rem 0.32rem 1.6rem;
  border: 0;
  border-radius: 0.48rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 780;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash-item:hover:not(:disabled) {
  transform: none;
  /* background: rgba(184, 149, 106, 0.1); */
  box-shadow: none;
}

.stash-item.active {
  /* background: #2b8cff; */
  background: rgba(184, 149, 106, 0.18);
  /* color: var(--text-heading);; */
}

.stash-empty {
  padding: 0.35rem 0.7rem 0.35rem 1.6rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.git-tree-search-panel {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-rows: auto auto auto minmax(0, 1fr);
  background: rgba(255, 255, 255, 0.72);
  overflow: hidden;
}

.git-tree-search-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.65rem;
  padding: 0.7rem 0.85rem 0.55rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
  background: linear-gradient(
    180deg,
    rgba(255, 253, 249, 0.96),
    rgba(246, 241, 233, 0.9)
  );
}

.git-tree-search-input-wrap {
  min-width: 0;
  height: 2.35rem;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0 0.75rem;
  border: 1px solid rgba(43, 109, 255, 0.28);
  border-radius: 0.78rem;
  background: rgba(255, 255, 255, 0.92);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.85),
    0 0 0 3px rgba(43, 109, 255, 0.07);
}

.git-tree-search-icon {
  padding: 0 !important;
  color: var(--text-heading);
  font-size: 20px !important;
  line-height: 1;
}

.git-tree-search-input-wrap input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-md);
  font-weight: 750;
}

.git-tree-search-input-wrap input::placeholder {
  color: var(--text-muted);
}

.git-tree-search-run,
.git-tree-search-clear {
  height: 2.25rem;
  border: 1px solid rgba(43, 109, 255, 0.35);
  border-radius: 0.66rem;
  background: #2b6dff;
  color: #fff;
  box-shadow: none;
  font-weight: 900;
  padding: 0 1rem;
}

.git-tree-search-run:hover:not(:disabled),
.git-tree-search-clear:hover:not(:disabled) {
  transform: none;
  box-shadow: 0 0.35rem 0.9rem rgba(43, 109, 255, 0.16);
}

.git-tree-search-run:disabled,
.git-tree-search-clear:disabled {
  cursor: wait;
  opacity: 0.58;
}

.git-tree-search-filters {
  display: grid;
  grid-template-columns:
    minmax(9rem, 0.8fr) minmax(12rem, 1.1fr)
    10rem 10rem auto;
  align-items: center;
  gap: 0.55rem;
  padding: 0.6rem 0.85rem;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.72);
}

.git-tree-search-filters label {
  min-width: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 0.42rem;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 850;
}

.git-tree-search-filters select,
.git-tree-search-filters input {
  min-width: 0;
  height: 1.9rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.52rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 760;
  outline: none;
  padding: 0 0.52rem;
}

.git-tree-search-clear {
  height: 1.95rem;
  border-color: rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.88);
  color: var(--text-secondary);
  padding: 0 0.75rem;
}

.git-tree-search-message {
  min-height: 1.9rem;
  display: flex;
  align-items: center;
  padding: 0 0.9rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.12);
  background: rgba(255, 255, 255, 0.56);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.git-tree-search-body {
  min-width: 0;
  min-height: 0;
  display: grid;
  width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  --search-result-width: 520px;
  --search-file-width: 300px;
  --search-result-table-columns: 7.4rem minmax(9rem, 1fr) 10.4rem;
  grid-template-columns:
    var(--search-result-width, 520px) 7px var(--search-file-width, 300px)
    7px minmax(500px, 1fr);
}

.git-tree-search-body.resizing {
  cursor: col-resize;
  user-select: none;
}

.git-tree-search-result-pane,
.git-tree-search-file-pane,
.git-tree-search-diff-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-right: 1px solid var(--border);
}

.git-tree-search-diff-pane {
  min-width: 500px;
  border-right: 0;
}

.git-tree-search-table-head,
.git-tree-search-file-pane header,
.git-tree-search-diff-pane header {
  flex: 0 0 2.35rem;
  display: grid;
  align-items: center;
  gap: 0;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.9);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 900;
}

.git-tree-search-table-head {
  grid-template-columns: var(--search-result-table-columns);
  padding: 0 0.7rem;
}

.git-tree-search-table-head span,
.git-tree-search-row > span {
  min-width: 0;
  overflow: hidden;
  padding: 0 0.45rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-tree-search-result-list,
.git-tree-search-file-list {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
}

.git-tree-search-resizer {
  width: 7px;
  flex: 0 0 7px;
  align-self: stretch;
  border: 0;
  border-left: 1px solid rgba(158, 142, 122, 0.16);
  border-right: 1px solid rgba(158, 142, 122, 0.08);
  border-radius: 0;
  background: linear-gradient(
    180deg,
    rgba(246, 241, 233, 0.86),
    rgba(232, 223, 211, 0.9)
  );
  box-shadow: inset 1px 0 0 rgba(255, 255, 255, 0.8);
  cursor: col-resize;
  padding: 0;
}
.git-tree-search-resizer:active {
  transform: none;
  box-shadow: none;
}

.git-tree-search-resizer:hover {
  background: linear-gradient(
    180deg,
    rgba(232, 223, 211, 0.98),
    rgba(216, 202, 184, 0.98)
  );
  border-left-color: rgba(184, 149, 106, 0.35);
  border-right-color: rgba(184, 149, 106, 0.35);
}

.search-result-resizer {
  border-right: 0;
}

.search-file-resizer {
  border-right: 0;
}

.git-tree-search-row {
  width: auto;
  min-width: 100%;
  min-height: 3.1rem;
  box-sizing: border-box;
  display: grid;
  grid-template-columns: var(--search-result-table-columns);
  grid-auto-rows: minmax(1.7rem, auto);
  align-items: center;
  padding: 0.25rem 0.7rem 0.35rem;
  border: 0;
  border-bottom: 1px solid rgba(158, 142, 122, 0.1);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
  text-align: left;
  font-size: var(--text-sm);
}

.git-tree-search-row:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.08);
  box-shadow: none;
}

.git-tree-search-row.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
}

.git-tree-search-desc {
  grid-column: 1 / -1;
  grid-row: 2;
  min-width: 0;
  display: block;
  padding-top: 0.05rem !important;
  color: var(--text-secondary);
  font-weight: 820;
}

.git-tree-search-hash {
  grid-column: 1;
  grid-row: 1;
}

.git-tree-search-author {
  grid-column: 2;
  grid-row: 1;
}

.git-tree-search-date {
  grid-column: 3;
  grid-row: 1;
}

.git-tree-search-desc em {
  display: inline-block;
  margin-right: 0.25rem;
  padding: 0.04rem 0.34rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-style: normal;
  font-size: 11px;
}

.git-tree-search-desc small {
  margin-left: 0.45rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.git-tree-search-hash,
.git-tree-search-author,
.git-tree-search-date {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-tree-search-hash {
  font-family: var(--font-mono);
  color: var(--text-muted);
}

.git-tree-search-author,
.git-tree-search-date {
  color: var(--text-heading);
  font-weight: 800;
}

.git-tree-search-snippets {
  grid-column: 1 / -1;
  min-width: 0;
  display: grid;
  gap: 0.22rem;
  padding: 0.15rem 0.45rem 0.1rem;
}

.git-tree-search-snippets p {
  min-width: 0;
  display: grid;
  grid-template-columns: 2.2rem minmax(5rem, 0.45fr) minmax(0, 1fr);
  align-items: center;
  gap: 0.36rem;
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.git-tree-search-snippets b {
  color: var(--primary-hover);
}

.git-tree-search-snippets code,
.git-tree-search-snippets span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-tree-search-snippets code {
  color: var(--text-secondary);
  font-family: var(--font-mono);
}

.git-tree-search-file-pane header,
.git-tree-search-diff-pane header {
  display: flex;
  justify-content: space-between;
  padding: 0 0.85rem;
}

.git-tree-search-file-pane header strong,
.git-tree-search-diff-pane header strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-tree-search-file-list {
  padding: 0.45rem;
  background: rgba(253, 252, 250, 0.72);
}

.git-tree-search-file-list > button {
  width: 100%;
  min-height: 2rem;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.38rem;
  margin-bottom: 0.2rem;
  padding: 0.28rem 0.35rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 760;
  text-align: left;
}

.git-tree-search-file-list > button:hover:not(:disabled),
.git-tree-search-file-list > button.active {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.git-tree-search-diff-pane .diff-code {
  flex: 1 1 0;
}

@media (max-width: 1500px) {
  .git-tree-search-filters {
    grid-template-columns:
      minmax(8rem, 1fr) minmax(10rem, 1fr)
      8.4rem 8.4rem auto;
  }

  .git-tree-search-body {
    grid-template-columns:
      var(--search-result-width, 1fr) 7px var(--search-file-width, 1fr)
      7px minmax(260px, 1fr);
  }
}

.stash-detail-panel {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: rgba(255, 255, 255, 0.72);
}

.stash-detail-panel header {
  flex: 0 0 2.7rem;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 1rem;
  padding: 0 0.9rem;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.9);
}

.stash-detail-panel header strong,
.stash-detail-panel header span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash-diff-modules {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  background: rgba(255, 255, 255, 0.72);
}

.stash-stat-block {
  margin: 0;
  padding: 0.65rem 1rem 0.75rem 7.1rem;
  border-bottom: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-heading);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.45;
  white-space: pre;
}

.stash-file-module {
  border-bottom: 1px solid var(--border);
  background: #fbfbfb;
}

.stash-file-module-header {
  height: 2.7rem;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0 0.9rem;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.9);
  color: var(--text-secondary);
}

.stash-file-module-header strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash-file-diff-code {
  flex: none;
  height: auto;
  max-height: none;
  overflow: visible;
}

.stash-raw-patch {
  margin: 0;
  padding: 0.85rem 1rem 1rem;
  color: #2f2922;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.git-file-open-menu {
  position: fixed;
  z-index: 3000;
  width: 10.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  padding: 0.45rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.85rem;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: var(--shadow-float);
  backdrop-filter: blur(16px);
}

.git-file-open-menu-item {
  width: 100%;
  min-height: 2.05rem;
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0 0.5rem;
  border: 0;
  border-radius: 0.55rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
  text-align: left;
}

.git-file-open-menu-item:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-heading);
  box-shadow: none;
}

.git-file-open-app-icon {
  flex: 0 0 auto;
  width: 1.08rem;
  height: 1.08rem;
  object-fit: contain;
  filter: drop-shadow(0 1px 1px rgba(45, 36, 26, 0.14));
}

.workspace-file-context-menu,
.git-diff-context-menu,
.branch-context-menu,
.stash-context-menu,
.project-context-menu,
.git-tree-search-commit-context-menu {
  position: fixed;
  z-index: 500;
  min-width: 7.2rem;
  padding: 0.35rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.65rem;
  background: rgba(246, 250, 250, 0.96);
  box-shadow: 0 0.8rem 2rem rgba(66, 56, 45, 0.18);
}

.workspace-file-context-menu button,
.git-diff-context-menu button,
.branch-context-menu button,
.stash-context-menu button,
.project-context-menu button,
.git-tree-search-commit-context-menu button {
  width: 100%;
  height: 2rem;
  display: block;
  padding: 0 0.75rem;
  border: 0;
  border-radius: 0.42rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 760;
  text-align: left;
}

.workspace-file-context-menu button:hover,
.git-diff-context-menu button:hover,
.branch-context-menu button:hover,
.stash-context-menu button:hover,
.project-context-menu button:hover,
.git-tree-search-commit-context-menu button:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  box-shadow: none;
}

.git-tree-search-commit-context-menu button:disabled {
  cursor: not-allowed;
  opacity: 0.42;
  color: var(--text-muted);
}
.git-tree-search-commit-context-menu button:disabled:hover {
  background: transparent;
}

.track-remote-branch-panel {
  position: fixed;
  z-index: 3000;
  width: min(26.25rem, calc(100vw - 1.5rem));
  max-height: min(32.5rem, calc(100vh - 1.5rem));
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.8rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 1rem 2.4rem rgba(66, 56, 45, 0.18);
  color: var(--text-heading);
  backdrop-filter: blur(16px);
}

.track-remote-panel-head {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 2rem;
  align-items: start;
  gap: 0.7rem;
  padding: 0.8rem 0.85rem 0.65rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
  background: rgba(246, 241, 233, 0.86);
}

.track-remote-panel-head div {
  min-width: 0;
  display: grid;
  gap: 0.24rem;
}

.track-remote-panel-head strong,
.track-remote-panel-head span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.track-remote-panel-head strong {
  font-size: var(--text-md);
  font-weight: 900;
}

.track-remote-panel-head span {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.track-remote-panel-head button {
  width: 2rem;
  height: 2rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: 19px;
  font-weight: 800;
  line-height: 1;
  padding: 0;
}

.track-remote-panel-head button:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
  box-shadow: none;
}

.track-remote-panel-search {
  padding: 0.65rem 0.75rem;
}

.track-remote-panel-list {
  min-height: 12rem;
  max-height: 22rem;
  overflow: auto;
  padding: 0.35rem;
}

.track-remote-panel-option {
  width: 100%;
  min-height: 2.15rem;
  display: grid;
  grid-template-columns: 1.2rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.48rem;
  padding: 0 0.7rem;
  border: 0;
  border-radius: 0.58rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 760;
  text-align: left;
}

.track-remote-panel-option:hover:not(:disabled),
.track-remote-panel-option.active {
  transform: none;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
  box-shadow: none;
}

.track-remote-panel-option.active {
  font-weight: 900;
}

.track-remote-panel-check {
  color: var(--primary-hover);
  font-weight: 900;
  text-align: center;
}

.track-remote-panel-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.track-remote-panel-option small {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
  white-space: nowrap;
}

.track-remote-panel-message {
  max-height: 5rem;
  overflow: auto;
  margin: 0;
  padding: 0.65rem 0.8rem;
  border-top: 1px solid rgba(158, 142, 122, 0.14);
  background: rgba(246, 241, 233, 0.62);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
}

.workspace-bulk-confirm-modal {
  width: min(34rem, 92vw);
  padding: 1.35rem;
  overflow: hidden;
}

.workspace-bulk-confirm-head {
  display: grid;
  grid-template-columns: 3.1rem minmax(0, 1fr);
  gap: 0.9rem;
  align-items: start;
}

.workspace-bulk-confirm-icon {
  width: 3.1rem;
  height: 3.1rem;
  display: grid;
  place-items: center;
  border-radius: 1rem;
  background: rgba(217, 154, 70, 0.14);
  color: #b36b18;
  font-size: 26.5px;
  font-weight: 900;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.76);
}

.workspace-bulk-confirm-modal.tone-danger .workspace-bulk-confirm-icon {
  background: rgba(185, 67, 53, 0.12);
  color: #b94335;
}

.workspace-bulk-confirm-head h3 {
  margin: 0 0 0.35rem;
  color: var(--text-heading);
  font-size: var(--text-xl);
  font-weight: 900;
  letter-spacing: -0.03em;
}

.workspace-bulk-confirm-head p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 760;
  line-height: 1.55;
}

.workspace-bulk-confirm-head b {
  color: var(--text-heading);
}

.workspace-bulk-confirm-warning {
  display: grid;
  gap: 0.18rem;
  margin-top: 1rem;
  padding: 0.75rem 0.85rem;
  border: 1px solid rgba(217, 154, 70, 0.24);
  border-radius: 0.85rem;
  background: linear-gradient(
    135deg,
    rgba(255, 247, 232, 0.92),
    rgba(255, 255, 255, 0.66)
  );
  color: #86531d;
  font-size: var(--text-sm);
  line-height: 1.5;
}

.workspace-bulk-confirm-modal.tone-danger .workspace-bulk-confirm-warning {
  border-color: rgba(185, 67, 53, 0.22);
  background: linear-gradient(
    135deg,
    rgba(255, 239, 236, 0.94),
    rgba(255, 255, 255, 0.66)
  );
  color: #963c31;
}

.workspace-bulk-confirm-warning strong {
  color: currentColor;
  font-weight: 900;
}

.workspace-bulk-confirm-files {
  margin-top: 0.9rem;
  margin-bottom: 50px;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.9rem;
  background: rgba(255, 255, 255, 0.68);
  overflow: hidden;
}

.workspace-bulk-confirm-files-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  height: 2.2rem;
  padding: 0 0.85rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
  background: rgba(246, 241, 233, 0.72);
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 900;
}

.workspace-bulk-confirm-files-title small {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.workspace-bulk-confirm-files ul {
  max-height: 12.4rem;
  overflow: auto;
  display: grid;
  gap: 0.16rem;
  margin: 0;
  padding: 0.45rem;
  list-style: none;
}

.workspace-bulk-confirm-files li {
  min-width: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 0.5rem;
  min-height: 2rem;
  padding: 0 0.45rem;
  border-radius: 0.55rem;
  color: var(--text-heading);
}

.workspace-bulk-confirm-files li:hover {
  background: rgba(184, 149, 106, 0.08);
}

.workspace-bulk-confirm-files code {
  min-width: 0;
  overflow: hidden;
  color: inherit;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 760;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-bulk-confirm-more {
  padding: 0 0.85rem 0.65rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.workspace-bulk-confirm-modal footer button.danger {
  border-color: rgba(185, 67, 53, 0.32);
  background: #b94335;
}

.workspace-bulk-confirm-modal.tone-warning footer button.danger {
  border-color: rgba(217, 154, 70, 0.36);
  background: #c47a22;
}

.stash-create-modal {
  width: min(38rem, 92vw);
}

.stash-create-desc {
  margin: 0 0 1.1rem;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 850;
  line-height: 1.5;
}

.stash-message-field {
  grid-template-columns: 5rem minmax(0, 1fr);
}

.stash-create-files {
  margin: 0.75rem 0 0 5.5rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.stash-confirm-modal {
  width: min(26rem, 92vw);
  text-align: center;
}

.stash-confirm-modal h3 {
  margin-top: 0.65rem;
}

.stash-confirm-modal p {
  margin: 0.75rem 0 1rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 760;
  line-height: 1.45;
}

.stash-app-icon {
  width: 4.2rem;
  height: 4.2rem;
  display: grid;
  place-items: center;
  margin: 0 auto 0.7rem;
  border-radius: 50%;
  background: linear-gradient(180deg, #1857ff, #0d3fd5);
  color: #fff;
  font-size: 32px;
  font-weight: 900;
}

.stash-vertical-actions {
  flex-direction: column;
}

.git-tree-operation-modal footer.stash-vertical-actions button {
  width: 100%;
}

.stash-apply-drop-row {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.9rem;
  color: var(--text-heading);
  font-weight: 800;
}

.stash-apply-drop-row input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b8cff;
}

.branch-filter-empty {
  margin: 0.25rem 0.35rem 0;
  padding: 0.65rem 0.8rem;
  border: 1px dashed rgba(184, 149, 106, 0.24);
  border-radius: 0.9rem;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.42);
  font-size: var(--text-sm);
  font-weight: 700;
  text-align: center;
}

.git-tree-filterbar,
.git-file-toolbar,
.git-diff-view header {
  border-bottom-color: var(--border);
  background: rgba(246, 241, 233, 0.88);
  color: var(--text-secondary);
}

.git-tree-filterbar {
  height: 2.9rem;
  padding: 0 1rem;
  gap: 0.55rem;
  font-size: var(--text-sm);
}

.commit-filter-fields {
  grid-column: 2 / -1;
  min-width: 0;
  width: min(100%, 60rem);
  display: grid;
  grid-template-columns:
    minmax(7.2rem, 1fr) minmax(6.2rem, 0.68fr)
    minmax(7.2rem, 1fr) minmax(7.2rem, 0.82fr);
  align-items: center;
  justify-self: start;
  gap: 0.35rem;
  padding-right: 3rem;
  box-sizing: border-box;
  overflow: visible;
}

.commit-filter-fields label {
  min-width: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 0.32rem;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 850;
}

/* 查询范围 tooltip：鼠标悬浮在查询框时展示提示 */
.commit-filter-field {
  position: relative;
}

.commit-filter-field::after {
  content: attr(data-tooltip);
  position: absolute;
  bottom: calc(100% + 0.45rem);
  left: 50%;
  transform: translateX(-50%);
  z-index: 90;
  width: max-content;
  max-width: min(20rem, calc(100vw - 2rem));
  padding: 0.5rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.55rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.5;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
  text-align: left;
  box-shadow: 0 0.45rem 1.2rem rgba(66, 56, 45, 0.18);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 140ms ease,
    visibility 140ms ease;
}

.commit-filter-field:hover::after {
  opacity: 1;
  visibility: visible;
}

/* 日期字段位于最右侧，将 tooltip 右对齐，避免溢出到窗口右边缘 */
.commit-filter-date-field::after {
  left: auto;
  right: 0;
  transform: none;
}

.commit-filter-fields input {
  min-width: 0;
  height: 1.85rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 750;
  outline: none;
  box-shadow:
    inset 1px 1px 4px rgba(168, 150, 130, 0.12),
    inset -1px -1px 4px rgba(255, 255, 255, 0.8);
}

.commit-filter-fields input:focus {
  border-color: rgba(43, 109, 255, 0.38);
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 0 0 2px rgba(43, 109, 255, 0.08);
}

.commit-filter-date-field {
  justify-self: start;
  width: 7.2rem;
}

.commit-filter-date-control {
  position: relative;
  min-width: 0;
  width: 100%;
}

.commit-filter-date-input {
  width: 100%;
  height: 1.85rem;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-heading);
  box-shadow:
    inset 1px 1px 4px rgba(168, 150, 130, 0.12),
    inset -1px -1px 4px rgba(255, 255, 255, 0.8);
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1;
}

.commit-filter-date-input:hover {
  transform: none;
  border-color: rgba(184, 149, 106, 0.34);
  box-shadow: none;
}

.commit-filter-date-input span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.commit-filter-date-icon {
  flex: 0 0 auto;
  width: 0.88rem;
  height: 0.88rem;
  color: var(--text-muted);
  stroke-linejoin: round;
}

.commit-filter-date-popover {
  position: absolute;
  top: calc(100% + 0.45rem);
  right: 0;
  z-index: 80;
  width: 15.2rem;
  padding: 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 0.9rem 2.2rem rgba(66, 56, 45, 0.18);
  color: var(--text-heading);
}

.commit-filter-calendar-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 1.8rem 1.8rem;
  align-items: center;
  gap: 0.25rem;
  margin-bottom: 0.65rem;
}

.commit-filter-calendar-head strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  font-weight: 850;
}

.commit-filter-calendar-head button,
.commit-filter-calendar-days button,
.commit-filter-date-popover footer button {
  border: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-heading);
  font-weight: 800;
  padding: 0;
}

.commit-filter-calendar-head button {
  height: 1.8rem;
  border-radius: 0.4rem;
  font-size: 16px;
}

.commit-filter-calendar-weekdays,
.commit-filter-calendar-days {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 0.15rem;
}

.commit-filter-calendar-weekdays span {
  padding: 0.2rem 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 850;
  text-align: center;
}

.commit-filter-calendar-days button {
  height: 1.85rem;
  border-radius: 0.28rem;
  font-size: var(--text-xs);
}

.commit-filter-calendar-days button:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.12);
}

.commit-filter-calendar-days button.muted {
  color: var(--text-muted);
  opacity: 0.58;
}

.commit-filter-calendar-days button.today {
  color: #2b6dff;
}

.commit-filter-calendar-days button.selected {
  background: #2b6dff;
  color: #fff;
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.38);
}

.commit-filter-date-popover footer {
  display: flex;
  justify-content: space-between;
  margin-top: 0.65rem;
}

.commit-filter-date-popover footer button {
  color: #2b6dff;
  font-size: var(--text-xs);
}

@media (max-width: 1500px) {
  .commit-filter-fields {
    width: 100%;
    grid-template-columns:
      minmax(8rem, 1fr) minmax(6.8rem, 0.75fr) minmax(8rem, 1fr)
      8.8rem;
    padding-right: 0.75rem;
    gap: 0.35rem;
  }

  .commit-filter-date-field {
    width: 8.8rem;
  }
}

.filterbar-dropdown-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.filterbar-dropdown {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  min-width: 0;
  padding: 0.35rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-heading);
  font-weight: 850;
  font-size: var(--text-sm);
  white-space: nowrap;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.78),
    0 0.1rem 0.3rem rgba(128, 102, 73, 0.05);
}

.filterbar-dropdown.open,
.filterbar-dropdown:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 249, 240, 0.92);
  color: var(--primary-hover);
}

.filterbar-dropdown span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filterbar-dropdown-icon {
  width: 0.72rem;
  height: 0.72rem;
  color: var(--text-muted);
  flex: 0 0 auto;
  transition: transform 160ms ease;
}

.filterbar-dropdown.open .filterbar-dropdown-icon {
  transform: rotate(180deg);
}

.filterbar-dropdown-menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  left: 0;
  z-index: 20;
  min-width: 18rem;
  max-width: 28rem;
  max-height: 30rem;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.9rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.8rem 2rem rgba(66, 56, 45, 0.14);
}

.filterbar-dropdown-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex: 0 0 auto;
  margin-bottom: 0.35rem;
  padding: 0.55rem 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 0.72rem;
  background: rgba(246, 241, 233, 0.8);
}

.filterbar-dropdown-search span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
}

.filterbar-dropdown-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
}

.filterbar-dropdown-search input::placeholder {
  color: var(--text-muted);
}

.filterbar-dropdown-list {
  min-height: 0;
  overflow: auto;
  display: grid;
  gap: 0.16rem;
  padding-right: 0.1rem;
}

.filterbar-dropdown-item {
  width: 100%;
  min-height: 2rem;
  padding: 0 0.7rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  text-align: left;
}

.filterbar-dropdown-item:hover:not(:disabled),
.filterbar-dropdown-item.active {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
}

.filterbar-dropdown-empty {
  padding: 0.7rem 0.6rem 0.45rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  text-align: center;
}

.branch-scope-menu-enter-active,
.branch-scope-menu-leave-active {
  transition:
    opacity 140ms ease,
    transform 140ms ease;
}

.branch-scope-menu-enter-from,
.branch-scope-menu-leave-to {
  opacity: 0;
  transform: translateY(-0.25rem) scale(0.98);
}

.branch-scope-menu-enter-to,
.branch-scope-menu-leave-from {
  opacity: 1;
  transform: translateY(0) scale(1);
}

.git-tree-filterbar span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-log-table-wrap {
  position: relative;
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
}

.git-log-table {
  position: relative;
  flex: 1 1 0;
  overflow-x: auto;
  overflow-y: auto;
  border-bottom: 1px solid var(--border);
  min-height: 0;
  min-width: 0;
  background: rgba(255, 255, 255, 0.44);
}

.git-log-jump-selected-wrap {
  position: absolute;
  right: 1rem;
  bottom: 1rem;
  z-index: 30;
  width: 2.3rem;
  height: 2.3rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.git-log-jump-selected-button {
  width: 2.3rem;
  height: 2.3rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 253, 249, 0.94);
  color: var(--primary-hover);
  box-shadow: 0 0.45rem 1.2rem rgba(66, 56, 45, 0.16);
  padding: 0;
  backdrop-filter: blur(8px);
}

.git-log-jump-selected-button:hover:not(:disabled) {
  transform: none;
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(255, 249, 240, 0.98);
  color: var(--text-heading);
  box-shadow: 0 0.55rem 1.35rem rgba(66, 56, 45, 0.2);
}

.git-log-jump-selected-button:disabled {
  cursor: not-allowed;
  opacity: 0.48;
}

.git-log-jump-selected-icon {
  width: 1.22rem;
  height: 1.22rem;
}

.git-log-jump-tooltip {
  position: absolute;
  right: calc(100% + 0.5rem);
  top: 50%;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  padding: 0.32rem 0.56rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.5rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  box-shadow: 0 0.45rem 1rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(-50%);
  transition:
    opacity 140ms ease,
    visibility 140ms ease;
}

.git-log-jump-selected-wrap:hover .git-log-jump-tooltip {
  opacity: 1;
  visibility: visible;
}

.git-log-head,
.git-log-row {
  grid-template-columns:
    var(--graph-width, 4.5rem) var(--log-desc-width, 16rem)
    var(--log-hash-width, 6.5rem) var(--log-author-width, 11rem)
    minmax(var(--log-date-width, 8rem), 1fr);
  width: max-content;
  min-width: 100%;
}

.git-log-head {
  position: sticky;
  top: 0;
  z-index: 4;
  height: 2.35rem;
  background: rgba(253, 252, 250, 0.96);
  border-bottom-color: var(--border);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.git-log-head > span,
.git-log-row > span {
  min-width: 0;
}

.git-log-head > span {
  overflow: visible;
}

.git-log-row > span {
  overflow: hidden;
}

.git-log-head span {
  position: relative;
  border-right-color: rgba(158, 142, 122, 0.18);
}

.git-log-head > span:first-child {
  overflow: hidden;
}

.log-head-resizable {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 0 0 auto;
  padding-right: 0.45rem;
}
.log-col-resizer:hover {
  box-shadow: none;
}

.log-head-desc {
  padding-left: 0.45rem;
  border-right: none !important;
}
.log-head-hash {
  border-right: none !important;
}
.log-head-author {
  border-right: none !important;
}

.log-head-graph {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 0 0 auto;
  padding-right: 0.45rem;
  border-right: none !important;
}

.log-head-resizable > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.log-col-resizer {
  position: absolute;
  top: 0;
  right: -10px;
  z-index: 20;
  width: 10px;
  height: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
  touch-action: none;
  pointer-events: auto;
}

.log-col-resizer-left {
  left: -10px;
  right: auto;
}

.log-col-resizer::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 22%;
  left: 50%;
  width: 1px;
  height: 100%;
  transform: translateX(-50%);
  background: rgba(158, 142, 122, 0.28);
}

.log-col-resizer:hover::before,
.log-col-resizer:active::before {
  background: rgba(184, 149, 106, 0.92);
  width: 2px;
}

.git-log-body {
  position: relative;
  min-width: max-content;
}

.git-log-virtual-window {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 2;
  width: max-content;
  min-width: 100%;
  will-change: transform;
}

.git-log-load-more-sentinel {
  position: absolute;
  left: 0;
  width: 100%;
  height: 1px;
}

.git-log-load-more {
  position: absolute;
  bottom: 0;
  left: 0;
  min-width: 100%;
  padding: 0.65rem 1rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 700;
  text-align: center;
}

.git-log-loading-more-overlay {
  position: sticky;
  left: 0;
  bottom: 50%;
  z-index: 35;
  display: grid;
  place-items: center;
  width: 100%;
  min-width: 100%;
  height: 0;
  transform: translateY(50%);
  pointer-events: none;
}

.git-log-loading-more-card {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.55rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 253, 249, 0.92);
  box-shadow: 0 0.5rem 1.2rem rgba(66, 56, 45, 0.12);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 800;
  white-space: nowrap;
}

.git-log-loading-more-spinner {
  width: 1.15rem;
  height: 1.15rem;
  margin: 0;
  border-width: 2px;
  flex: 0 0 auto;
}

.graph-layer {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
  overflow: hidden;
  pointer-events: none;
}

.git-log-row {
  position: relative;
  z-index: 2;
  height: 28px;
  min-height: 28px;
  border-radius: 0;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
  cursor: default;
}

.git-log-row:hover:not(:disabled) {
  transform: none;
  box-shadow: none;
}
.git-log-row:hover:not(.active) {
  background: rgba(223, 214, 203, 0.2);
}
.git-log-row:hover:not(:disabled) .desc,
.git-log-row:hover:not(:disabled) .hash,
.git-log-row:hover:not(:disabled) .author,
.git-log-row:hover:not(:disabled) .date {
  background: #f7f5f3;
}
.git-log-row.active:not(:disabled) .desc,
.git-log-row.active:not(:disabled) .hash,
.git-log-row.active:not(:disabled) .author,
.git-log-row.active:not(:disabled) .date {
  background: #f2ebe3;
}

.git-log-row.flash-anchor:not(:disabled)::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 4;
  /* border: 2px solid rgba(43, 109, 255, 1); */
  /* border-radius: 0.42rem; */
  pointer-events: none;
  animation: gitLogAnchorFlash 0.5s ease-in-out 2;
}

.git-log-row.active {
  background: rgba(223, 214, 203, 0.5);
  color: var(--text-heading);
}

.git-log-row.graph-only {
  pointer-events: none;
}

.git-log-row.graph-only .desc,
.git-log-row.graph-only .hash,
.git-log-row.graph-only .author,
.git-log-row.graph-only .date {
  color: transparent;
}

.graph-lines {
  position: relative;
  z-index: 3;
  height: 28px;
  width: var(--graph-width, 4.5rem);
  min-width: var(--graph-width, 4.5rem);
  padding-left: 0;
  overflow: visible;
}

.graph-text {
  white-space: pre;
  color: var(--muted);
  font-family:
    ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono",
    monospace;
  font-size: 11.5px;
  line-height: 28px;
}

.graph-node-svg {
  display: none;
}

.graph-path {
  fill: none;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}

.graph-layer .graph-path {
  pointer-events: none;
  cursor: pointer;
  transition:
    stroke 160ms ease,
    opacity 160ms ease;
}

.graph-node {
  stroke-width: 2;
  vector-effect: non-scaling-stroke;
}

.graph-node.head,
.graph-node.merge {
  fill: currentColor;
}

.graph-head-ring,
.graph-head-ripple {
  fill: none;
  stroke-width: 1.5;
  vector-effect: non-scaling-stroke;
}

.graph-head-ripple {
  opacity: 0.35;
}

.git-log-row.active .graph-node {
  stroke-width: 2.3;
}

.git-detail-resizer {
  height: 0.7rem;
  flex: 0 0 0.7rem;
  border: 0;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid transparent;
  border-radius: 0;
  background: rgba(246, 241, 233, 0.6);
  box-shadow: none;
  cursor: row-resize;
  padding: 0;
}
.git-detail-resizer:active {
  transform: translateY(0) scale(1);
}
.git-detail-resizer:hover,
.git-tree-content.resizing .git-detail-resizer {
  border-top-color: rgba(184, 149, 106, 0.42);
  border-bottom-color: rgba(184, 149, 106, 0.32);
  background: rgba(184, 149, 106, 0.16);
}

.git-detail-split {
  flex: 0 0 auto;
  min-height: 11.25rem;
  display: grid;
  grid-template-columns: var(--detail-file-width, 23rem) 0.45rem minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  overflow: hidden;
}

.git-detail-split.resizing {
  cursor: col-resize;
  user-select: none;
}

.git-detail-file-resizer {
  width: 0.45rem;
  align-self: stretch;
  border: 0;
  border-right: 1px solid var(--border);
  border-left: 1px solid transparent;
  border-radius: 0;
  background: rgba(246, 241, 233, 0.5);
  box-shadow: none;
  cursor: col-resize;
  padding: 0;
}
.git-detail-file-resizer:active {
  transform: translateY(0) scale(1);
}
.git-detail-file-resizer:hover,
.git-detail-split.resizing .git-detail-file-resizer {
  background: rgba(184, 149, 106, 0.16);
  border-left-color: rgba(184, 149, 106, 0.35);
  border-right-color: rgba(184, 149, 106, 0.42);
}

.git-file-list {
  border-right-color: var(--border);
  background: rgba(253, 252, 250, 0.76);
}

.git-file-list-scroll > button {
  width: 100%;
  min-width: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.34rem;
  border: 0;
  border-radius: 5px;
  background: #fff;
  box-shadow: none;
  text-align: left;
  padding: 0.3rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  margin-bottom: 0.2rem;
  /* margin-right: 0.5rem; */
  /* padding-right: 0.5rem; */
  white-space: nowrap;
  cursor: default;
}

.git-file-list-scroll > button:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.08);
  box-shadow: none;
}

.git-file-list-scroll > button.active {
  font-weight: 800;
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
}

.git-commit-card {
  padding: 1rem 1.25rem;
  border-top-color: var(--border);
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.42),
    rgba(246, 241, 233, 0.46)
  );
}

.git-commit-card h3 {
  margin-bottom: 0.8rem;
  color: var(--text-heading);
  font-size: var(--text-lg);
  display: -webkit-box;
  overflow: hidden;
  text-overflow: ellipsis;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  white-space: normal;
}

.git-commit-card.collapsed h3 {
  margin-bottom: 0;
}

.commit-card-toggle {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary-hover);
  font-size: 16px;
}

.commit-card-toggle:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
}

.git-commit-card p {
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.git-diff-view {
  background: rgba(255, 255, 255, 0.72);
}

.git-diff-view pre {
  padding: 1rem 1.25rem;
  background: linear-gradient(
    90deg,
    rgba(246, 241, 233, 0.86) 0 3.4rem,
    rgba(255, 255, 255, 0.78) 3.4rem
  );
  color: #2f2922;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.65;
}

.diff-code {
  flex: 1 1 0;
  /* height: 0; */
  min-height: 0;
  overflow: auto;
  /* overscroll-behavior: contain; */
  background: #fbfbfb;
  color: #292929;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.58;
}

.diff-code-lines {
  display: inline-block;
  min-width: 100%;
}

.diff-line {
  display: grid;
  /* 行号栏列宽按行号位数自适应（由 .diff-code-lines 上的 --diff-gutter-width 提供），
     避免 5 位及以上行号溢出到下一列、被不透明背景遮挡。 */
  grid-template-columns:
    var(--diff-gutter-width, 2.6rem) var(--diff-gutter-width, 2.6rem) 1.35rem
    max-content;
  min-width: 100%;
  white-space: pre;
}

.diff-line-no,
.diff-marker {
  user-select: none;
}

.diff-line-no {
  position: sticky;
  z-index: 2;
  padding: 0 0.55rem;
  background: #f2f2f2;
  color: #a1a1a1;
  text-align: right;
}

.diff-line-no.old {
  left: 0;
}

.diff-line-no.new {
  /* 跟随第 1 列实际宽度，保证两列行号始终并列、不重叠。 */
  left: var(--diff-gutter-left, 2.6rem);
  border-right: 1px solid #dedede;
}

.diff-marker {
  padding: 0 0.35rem;
  text-align: center;
  color: #9c9c9c;
}

.diff-line code {
  display: block;
  padding: 0 1rem 0 0.35rem;
  font: inherit;
  color: inherit;
  border-radius: 0;
  background: transparent;
}

.diff-line code.diff-hunk-code {
  min-width: 28rem;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 1rem;
  padding: 5px 0;
}

.diff-hunk-code > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.workspace-hunk-discard-button {
  flex: 0 0 auto;
  height: 1.65rem;
  padding: 0 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.42rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-secondary);
  box-shadow: none;
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 850;
  line-height: 1;
}

.workspace-hunk-discard-button:hover:not(:disabled) {
  transform: none;
  border-color: rgba(184, 149, 106, 0.38);
  background: rgba(255, 249, 240, 0.96);
  color: var(--text-heading);
  box-shadow: none;
}

.workspace-hunk-discard-button:disabled {
  cursor: wait;
  opacity: 0.58;
}

.workspace-hunk-discard-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 3200;
  display: grid;
  place-items: center;
  padding: 2rem;
  background: rgba(42, 34, 28, 0.42);
  backdrop-filter: blur(8px);
}

.workspace-hunk-discard-confirm-modal {
  width: min(31rem, 92vw);
  display: grid;
  grid-template-columns: 3.1rem minmax(0, 1fr);
  gap: 0.35rem 0.9rem;
  align-items: start;
  overflow: hidden;
  padding: 1.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.05rem;
  background: rgba(255, 253, 249, 0.96);
  box-shadow: var(--shadow-modal);
  color: var(--text);
  text-align: left;
}

.workspace-hunk-discard-confirm-icon-wrap {
  grid-column: 1;
  grid-row: 1 / span 2;
  width: 3.1rem;
  height: 3.1rem;
  display: grid;
  place-items: center;
  margin: 0;
  border-radius: 1rem;
  background: rgba(217, 154, 70, 0.14);
  color: #b36b18;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.76);
}

.workspace-hunk-discard-confirm-icon {
  position: relative;
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  border-radius: inherit;
  background: transparent;
  box-shadow: none;
}

.workspace-hunk-discard-confirm-icon::before {
  content: "↺";
  color: currentColor;
  font-size: 26.5px;
  font-weight: 900;
  line-height: 1;
}

.workspace-hunk-discard-confirm-icon::after {
  content: none;
}

.workspace-hunk-discard-confirm-icon span {
  display: none;
}

.workspace-hunk-discard-confirm-modal h3 {
  grid-column: 2;
  margin: 0 0 0.25rem;
  color: var(--text-heading);
  font-size: var(--text-xl);
  font-weight: 900;
  line-height: 1.2;
  letter-spacing: -0.03em;
}

.workspace-hunk-discard-confirm-modal p {
  grid-column: 2;
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 760;
  line-height: 1.55;
}

.workspace-hunk-discard-confirm-modal footer {
  grid-column: 1 / -1;
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  margin-top: 1.15rem;
}

.workspace-hunk-discard-confirm-modal footer button {
  min-width: 5.2rem;
  height: 2.2rem;
  padding: 0 1rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.65rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-secondary);
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 850;
}

.workspace-hunk-discard-confirm-modal footer button:hover:not(:disabled) {
  transform: none;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.25);
}

.workspace-hunk-discard-confirm-modal
  footer
  button.cancel:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.1);
}

.workspace-hunk-discard-confirm-modal footer button.primary {
  border-color: rgba(43, 109, 255, 0.35);
  background: #2b6dff;
  color: #fff;
}

.workspace-hunk-discard-confirm-modal footer button:disabled {
  cursor: wait;
  opacity: 0.58;
}

.diff-line-hunk {
  position: sticky;
  top: 0;
  z-index: 3;
  color: #8a8a8a;
  background: #eeeeee;
  /* 不要在这一层改 font-size：行号栏列宽用的是 ch 单位，ch 按“该行自己的字号”解析，
     若 hunk 行字号小于普通行（例如 11.5px vs 12px），两行的行号栏/标记栏/代码栏就会相差
     1ch（约 3px）而整体错位。小字号只下发给 hunk 行的子元素。 */
}

.diff-line-hunk .diff-line-no,
.diff-line-hunk .diff-marker {
  background: #eeeeee;
}

.diff-line-hunk .diff-line-no,
.diff-line-hunk .diff-marker,
.diff-line-hunk code {
  font-size: 11.5px;
}

.diff-line-hunk code {
  color: #8a8a8a;
}

.diff-line-add {
  color: #226b36;
  background: #e8f7ed;
}

.diff-line-add .diff-line-no,
.diff-line-add .diff-marker {
  background: #dcf0e3;
  color: #62a276;
}

.diff-line-delete {
  color: #9b3129;
  background: #fde9e7;
}

.diff-line-delete .diff-line-no,
.diff-line-delete .diff-marker {
  background: #f6deda;
  color: #c06e65;
}

.diff-line-context {
  background: #fbfbfb;
}

.diff-line-context .diff-line-no,
.diff-line-context .diff-marker {
  background: #f2f2f2;
}

.diff-line-context:hover,
.diff-line-add:hover,
.diff-line-delete:hover {
  filter: brightness(0.985);
}

.git-tree-loading,
.git-tree-error,
.git-tree-empty {
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.git-nav-section > span.c-cursor {
  transition:
    background-color 160ms ease,
    color 160ms ease,
    box-shadow 160ms ease;
}

.git-nav-section > span.c-cursor:hover:not(.active) {
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  box-shadow: none;
}

.git-nav-section span.active {
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
}

.workspace-status-panel {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(260px, auto) 0.45rem minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  overflow: hidden;
  border-top: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.62);
}

.workspace-status-file-pane {
  min-width: 336px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* border-right: 1px solid var(--border); */
  background: rgba(253, 252, 250, 0.9);
}

.workspace-status-resizer {
  width: 0.43rem;
  flex: 0 0 0.6rem;
  align-self: stretch;
  border: 0;
  /* border-right: 1px solid rgba(184, 149, 106, 0.26);
  border-left: 1px solid transparent; */
  border-radius: 0;
  background: linear-gradient(
    180deg,
    rgba(246, 241, 233, 0.96),
    rgba(232, 223, 211, 0.94)
  );
  box-shadow: inset 1px 0 0 rgba(255, 255, 255, 0.82);
  cursor: col-resize;
  padding: 0;
  position: relative;
  z-index: 2;
}

/* .workspace-status-resizer::before {
  content: "";
  position: absolute;
  top: 18%;
  bottom: 18%;
  left: 50%;
  width: 2px;
  transform: translateX(-50%);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.62);
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.45);
} */

.workspace-status-resizer:hover,
.workspace-status-panel .workspace-status-resizer:active {
  background: linear-gradient(
    180deg,
    rgba(232, 223, 211, 0.98),
    rgba(216, 202, 184, 0.98)
  );
  transform: scale(1);
}

.workspace-status-resizer:hover::before,
.workspace-status-panel .workspace-status-resizer:active::before {
  width: 3px;
  background: rgba(184, 149, 106, 0.92);
}

.workspace-status-toolbar {
  flex: 0 0 2.35rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  padding: 0 0.75rem;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.9);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 800;
}

.workspace-status-toolbar label {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
}

.workspace-status-toolbar label.workspace-status-toolbar-title {
  position: relative;
  overflow: visible;
}

/* 标题悬浮展示完整文案 tooltip（左侧 label 被截断时可读全文） */
.workspace-status-toolbar label.workspace-status-toolbar-title::after {
  content: attr(data-tooltip);
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  transform: translateY(-3px);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
  max-width: min(24rem, 70vw);
  padding: 0.32rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.45rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 0.4rem 0.9rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 140ms ease,
    visibility 140ms ease,
    transform 140ms ease;
}

.workspace-status-toolbar label.workspace-status-toolbar-title:hover::after {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}

.workspace-status-toolbar span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-status-toolbar button {
  border: 0;
  background: transparent;
  box-shadow: none;
  color: var(--primary-hover);
  font-weight: 600;
  padding: 3px 10px;
  border-radius: 6px;
}
.workspace-status-toolbar button.workspace-discard-all-button {
  color: #b94335;
}
.workspace-status-toolbar button:hover:not(:disabled) {
  color: var(--text-heading);
  background: rgba(184, 149, 106, 0.12);
}
.workspace-status-toolbar
  button.workspace-discard-all-button:hover:not(:disabled) {
  background: rgba(185, 67, 53, 0.1);
  color: #a33722;
}

/* 工具栏图标按钮 + 悬浮 tooltip */
.workspace-status-toolbar button.workspace-bulk-action-button,
.workspace-status-toolbar button.workspace-status-refresh-button,
.workspace-status-toolbar button.workspace-discard-all-button {
  position: relative;
  width: 1.85rem;
  min-width: 1.85rem;
  height: 1.85rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 6px;
  color: var(--text-secondary);
}

.workspace-status-toolbar button.workspace-bulk-action-button::after,
.workspace-status-toolbar button.workspace-status-refresh-button::after,
.workspace-status-toolbar button.workspace-discard-all-button::after {
  content: attr(aria-label);
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  transform: translateY(-3px);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
  max-width: 240px;
  padding: 0.32rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.45rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1;
  white-space: nowrap;
  box-shadow: 0 0.4rem 0.9rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 140ms ease,
    visibility 140ms ease,
    transform 140ms ease;
}

.workspace-status-toolbar
  button.workspace-bulk-action-button:hover:not(:disabled)::after,
.workspace-status-toolbar
  button.workspace-status-refresh-button:hover:not(:disabled)::after,
.workspace-status-toolbar
  button.workspace-discard-all-button:hover:not(:disabled)::after {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}

.workspace-status-toolbar button.workspace-bulk-action-button:disabled::after,
.workspace-status-toolbar button.workspace-discard-all-button:disabled::after {
  pointer-events: none;
}

.workspace-icon {
  font-size: 17px;
  line-height: 1;
}

.workspace-status-toolbar button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.workspace-status-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  flex-shrink: 0;
}

.workspace-status-type-filter {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.workspace-status-type-filter-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  height: 1.7rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 800;
  line-height: 1;
  cursor: default;
  box-shadow: none;
  transition:
    background-color 160ms ease,
    color 160ms ease,
    border-color 160ms ease,
    box-shadow 160ms ease;
}

/* 类型筛选触发器的悬浮 tooltip：展示「按类型筛选」完整解释 */
.workspace-status-type-filter-trigger.has-tooltip::after {
  content: attr(data-tooltip);
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  transform: translateY(-3px);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
  max-width: min(18rem, 70vw);
  padding: 0.32rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.45rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 0.4rem 0.9rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 140ms ease,
    visibility 140ms ease,
    transform 140ms ease;
}

.workspace-status-type-filter-trigger.has-tooltip:hover::after {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}

.workspace-status-type-filter-trigger:hover {
  transform: none;
  border-color: rgba(184, 149, 106, 0.38);
  background: rgba(255, 249, 240, 0.92);
  color: var(--text-heading);
}

.workspace-status-type-filter.open .workspace-status-type-filter-trigger {
  border-color: rgba(43, 109, 255, 0.35);
  background: rgba(43, 109, 255, 0.1);
  color: #2b6dff;
}

.workspace-status-type-filter-label {
  min-width: 0;
  max-width: 6.5rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-status-type-filter-count {
  min-width: 1.1rem;
  height: 1.1rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.3rem;
  border-radius: 999px;
  background: rgba(74, 65, 54, 0.1);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 850;
  line-height: 1;
}

.workspace-status-type-filter-icon {
  width: 0.78rem;
  height: 0.78rem;
  flex: 0 0 auto;
  color: var(--text-muted);
  transition: transform 160ms ease;
}

.workspace-status-type-filter.open .workspace-status-type-filter-icon {
  transform: rotate(180deg);
}

.workspace-status-type-filter-menu {
  position: absolute;
  top: calc(100% + 0.3rem);
  left: 0;
  z-index: 60;
  min-width: 9rem;
  overflow: hidden;
  padding: 0.28rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.8rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.85rem 2rem rgba(66, 56, 45, 0.16);
  backdrop-filter: blur(14px);
}

.workspace-status-type-filter-option {
  width: 100%;
  min-height: 1.9rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5rem;
  padding: 0 0.65rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  text-align: left;
  cursor: pointer;
}

.workspace-status-type-filter-option:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
}

.workspace-status-type-filter-option.active {
  background: rgba(43, 109, 255, 0.1);
  color: #2b6dff;
  font-weight: 850;
}

.workspace-status-type-filter-option.active.type-conflict {
  background: rgba(216, 67, 21, 0.12);
  color: #a33722;
}

.workspace-status-type-filter-option.active.type-added {
  background: rgba(73, 164, 97, 0.12);
  color: #2f7a44;
}

.workspace-status-type-filter-option.active.type-deleted {
  background: rgba(216, 80, 69, 0.12);
  color: #b0362b;
}

.workspace-status-type-filter-option.active.type-renamed {
  background: rgba(123, 90, 166, 0.12);
  color: #6a4a94;
}

.workspace-status-type-filter-option.active.type-modified {
  background: rgba(240, 184, 79, 0.16);
  color: #a86f16;
}

.workspace-status-type-filter-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-status-type-filter-option-count {
  min-width: 1.1rem;
  height: 1.1rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.3rem;
  border-radius: 999px;
  background: rgba(74, 65, 54, 0.08);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
}

.workspace-staging-view-wrap,
.workspace-bulk-action-wrap {
  position: relative;
  display: inline-flex;
}

.workspace-staging-view-button {
  position: relative;
  min-width: 2.35rem;
  height: 1.8rem;
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  justify-content: center;
  padding: 0 0.3rem !important;
}

/* 视图切换按钮（☰）悬浮 tooltip */
.workspace-staging-view-button::after {
  content: attr(aria-label);
  position: absolute;
  top: calc(100% + 8px);
  right: 50%;
  transform: translateX(50%) translateY(-3px);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
  max-width: 240px;
  padding: 0.32rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.45rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1;
  white-space: nowrap;
  box-shadow: 0 0.4rem 0.9rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 140ms ease,
    visibility 140ms ease,
    transform 140ms ease;
}

.workspace-staging-view-button:hover::after {
  opacity: 1;
  visibility: visible;
  transform: translateX(50%) translateY(0);
}

.workspace-staging-view-button svg {
  width: 0.82rem;
  height: 0.82rem;
  transition: transform 160ms ease;
}

.workspace-staging-view-button.open svg {
  transform: rotate(180deg);
}

.workspace-staging-view-icon {
  padding: 0 !important;
  font-size: 17px !important;
  line-height: 1;
}

.workspace-staging-view-button.open,
.workspace-bulk-action-button.open {
  color: var(--text-heading);
  background: rgba(184, 149, 106, 0.12);
}

.workspace-staging-view-menu,
.workspace-bulk-action-menu {
  position: absolute;
  top: calc(100% + 0.25rem);
  left: 0;
  z-index: 40;
  min-width: 7rem;
  padding: 0.35rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.65rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.8rem 2rem rgba(66, 56, 45, 0.16);
}

.workspace-staging-view-menu {
  min-width: 11rem;
  left: auto;
  transform: translate(-5%, 0);
}

.workspace-staging-view-menu button,
.workspace-bulk-action-menu button {
  width: 100%;
  height: 2rem;
  display: block;
  padding: 0 0.7rem;
  border-radius: 0.42rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  text-align: left;
  white-space: nowrap;
}

.workspace-staging-view-menu button {
  display: grid;
  grid-template-columns: 1.15rem 1.15rem minmax(0, 1fr);
  align-items: center;
  gap: 0.38rem;
}

.workspace-staging-view-menu button.active {
  background: rgba(184, 149, 106, 0.12);
  font-weight: 850;
}

.workspace-staging-menu-check {
  color: var(--text-heading);
  font-weight: 900;
  text-align: center;
}

.workspace-staging-menu-icon {
  position: relative;
  width: 1rem;
  height: 1rem;
  border-radius: 0.2rem;
  border: 1px solid rgba(74, 65, 54, 0.58);
}

.workspace-staging-menu-icon.flat::before,
.workspace-staging-menu-icon.flat::after {
  content: "";
  position: absolute;
  left: 0.18rem;
  right: 0.18rem;
  height: 1px;
  background: currentColor;
}

.workspace-staging-menu-icon.flat::before {
  top: 0.32rem;
}

.workspace-staging-menu-icon.flat::after {
  top: 0.62rem;
}

.workspace-staging-menu-icon.split {
  display: grid;
  grid-template-columns: 1fr;
  grid-template-rows: 1fr 1fr;
}

.workspace-staging-menu-icon.split::before {
  content: "";
  align-self: center;
  width: 100%;
  height: 1px;
  background: rgba(74, 65, 54, 0.58);
}

.workspace-staging-view-menu button:hover:not(:disabled),
.workspace-bulk-action-menu button:hover:not(:disabled) {
  transform: none;
  background: rgba(184, 149, 106, 0.14);
  box-shadow: none;
}

.workspace-status-file-list {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  padding: 0.6rem 0.75rem;
}

.workspace-status-file-pane.split-staging-view .workspace-status-file-list {
  display: grid;
  grid-template-rows: var(--workspace-staging-top-height, 180px) 0.45rem minmax(
      0,
      1fr
    );
  gap: 0;
  padding: 0;
  overflow: hidden;
}

.workspace-status-file-list.resizing {
  user-select: none;
}

.workspace-staging-resizer {
  width: 100%;
  min-height: 0.45rem;
  height: 0.45rem;
  display: block;
  border: 0;
  border-top: 1px solid rgba(158, 142, 122, 0.16);
  border-bottom: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 0;
  background: linear-gradient(
    180deg,
    rgba(246, 241, 233, 0.96),
    rgba(232, 223, 211, 0.94)
  );
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.82);
  cursor: row-resize;
  padding: 0;
  touch-action: none;
  z-index: 2;
}

.workspace-staging-resizer:hover,
.workspace-status-file-list.resizing .workspace-staging-resizer,
.workspace-staging-resizer:active {
  background: linear-gradient(
    180deg,
    rgba(232, 223, 211, 0.98),
    rgba(216, 202, 184, 0.98)
  );
  border-top-color: rgba(184, 149, 106, 0.42);
  border-bottom-color: rgba(184, 149, 106, 0.32);
}

.workspace-staging-section {
  min-height: 0;
  overflow: auto;
  padding: 0.6rem 0.75rem;
}

.workspace-staging-section + .workspace-staging-section {
  border-top: 1px solid var(--border);
}

.workspace-staging-section-title {
  min-height: 2rem;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0 0 0.45rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 850;
}

.workspace-staging-section-title input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b8cff;
}

.workspace-staging-empty {
  padding: 0.45rem 0.35rem 0.75rem 2rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 760;
}

.workspace-status-file-row {
  width: 100%;
  min-height: 2rem;
  display: grid;
  grid-template-columns: 1.15rem 1.05rem minmax(0, 1fr) auto 1.55rem 1.7rem;
  align-items: center;
  gap: 0.36rem;
  padding: 0 0.35rem;
  border: 0;
  border-radius: 0.48rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-heading);
  text-align: left;
  font-size: var(--text-sm);
  line-height: 1;
  cursor: default;
}

.workspace-status-file-row:hover:not(:disabled) {
  transform: none;
  /* background: rgba(184, 149, 106, 0.1); */
  box-shadow: none;
}

.workspace-status-file-row.active {
  background: #0b67dc;
  color: #fff;
}

.workspace-status-file-row input {
  width: 1rem;
  height: 1rem;
  accent-color: #2b8cff;
}

.workspace-file-change-badge.type-added {
  background: #49a461;
}

.workspace-file-change-badge.type-deleted {
  background: #d85045;
}

.workspace-file-change-badge.type-renamed,
.workspace-file-change-badge.type-copied {
  background: #7b5aa6;
}

.workspace-file-change-badge.type-conflict {
  background: #d84315;
  color: #fff;
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.28) inset,
    0 0 0 1px rgba(216, 67, 21, 0.18);
  font-weight: 900;
}

.workspace-file-change-badge.type-modified {
  background: #f0b84f;
}

.workspace-status-file-row.active .workspace-file-change-badge {
  box-shadow:
    0 0 0 1px rgba(255, 255, 255, 0.34) inset,
    0 0.08rem 0.2rem rgba(0, 0, 0, 0.14);
}

.workspace-status-file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 800;
  margin-left: 6px;
}

.workspace-status-file-row small {
  align-self: center;
  justify-self: end;
  opacity: 0.76;
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
}

.git-file-open-button {
  position: relative;
  width: 1.35rem;
  height: 1.35rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  justify-self: end;
  padding: 0 !important;
  border-radius: 0.34rem;
  color: currentColor;
  opacity: 0.68;
  cursor: pointer;
}

.git-file-open-button::after {
  content: attr(aria-label);
  position: absolute;
  right: calc(100% + 0.45rem);
  top: 50%;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: max-content;
  padding: 0.28rem 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.42rem;
  background: rgba(255, 253, 249, 0.98);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1;
  white-space: nowrap;
  box-shadow: 0 0.4rem 0.9rem rgba(66, 56, 45, 0.14);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(-50%) translateX(0.15rem);
  transition:
    opacity 140ms ease,
    visibility 140ms ease,
    transform 140ms ease;
}

.git-file-open-button:hover::after,
.git-file-open-button:focus-visible::after {
  opacity: 1;
  visibility: visible;
  transform: translateY(-50%) translateX(0);
}

.git-file-open-button svg {
  width: 0.92rem;
  height: 0.92rem;
}

.git-file-open-button:hover,
.git-file-open-button:focus-visible {
  background: rgba(184, 149, 106, 0.14);
  opacity: 1;
  outline: none;
}

.workspace-status-file-row.active .git-file-open-button:hover,
.workspace-status-file-row.active .git-file-open-button:focus-visible {
  background: rgba(255, 255, 255, 0.22);
}

.workspace-file-more {
  width: 1.45rem;
  height: 1.45rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  justify-self: end;
  padding: 0 !important;
  border-radius: 0.34rem;
  color: currentColor;
  font-size: 14px;
  font-weight: 900;
  line-height: 1;
  /* letter-spacing: -0.12em; */
  opacity: 0.85;
}

.workspace-file-more:hover {
  background: rgba(255, 255, 255, 0.22);
  opacity: 1;
}

.workspace-status-diff-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.72);
}

.workspace-status-diff-pane header {
  flex: 0 0 2.7rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0 0.9rem;
  border-bottom: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.9);
}

.workspace-status-diff-pane header .workspace-status-loading {
  width: 120px;
  text-align: center;
}

.workspace-status-diff-pane header.conflict {
  border-bottom-color: rgba(216, 67, 21, 0.18);
  background: linear-gradient(
    180deg,
    rgba(255, 242, 239, 0.98),
    rgba(255, 250, 248, 0.96)
  );
}

.workspace-status-diff-pane header strong {
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-status-diff-pane header.conflict strong {
  color: #a33722;
}

.workspace-conflict-view {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 0.85rem 0.9rem 0.95rem;
  overflow: hidden;
  background: linear-gradient(
    180deg,
    rgba(255, 250, 248, 0.92),
    rgba(255, 255, 255, 0.78)
  );
}

.workspace-conflict-banner {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.75rem 0.85rem;
  border: 1px solid rgba(216, 67, 21, 0.18);
  border-radius: 0.85rem;
  background: linear-gradient(
    135deg,
    rgba(255, 239, 236, 0.98),
    rgba(255, 250, 248, 0.96)
  );
  color: #a33722;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.82);
}

.workspace-conflict-icon {
  width: 1.6rem;
  height: 1.6rem;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: 999px;
  background: #d84315;
  color: #fff;
  font-size: 16px;
  font-weight: 900;
  box-shadow: 0 0.18rem 0.45rem rgba(216, 67, 21, 0.18);
}

.workspace-conflict-copy {
  min-width: 0;
  display: grid;
  gap: 0.15rem;
}

.workspace-conflict-copy strong {
  color: #8d2d1d;
  font-size: var(--text-sm);
  font-weight: 900;
}

.workspace-conflict-copy span {
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.45;
}

.workspace-conflict-raw-patch {
  flex: 1 1 0;
  min-height: 0;
  margin: 0;
  overflow: auto;
  padding: 0.95rem 1rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.85rem;
  background: #fcfcfc;
  color: #2f2922;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.65;
  white-space: pre;
}

.workspace-commit-box {
  flex: 0 0 auto;
  padding: 0.85rem 0.9rem;
  border-top: 1px solid var(--border);
  background: rgba(246, 241, 233, 0.82);
}

.workspace-commit-box-bottom {
  grid-column: 1 / -1;
  grid-row: 2;
  display: grid;
  grid-template-columns: 2.4rem minmax(0, 1fr) auto auto;
  gap: 0.55rem 0.75rem;
  align-items: start;
  padding: 0.8rem 1rem 0.75rem;
  background: rgba(246, 241, 233, 0.92);
}

.workspace-commit-box-bottom .workspace-commit-author {
  display: contents;
}

.workspace-commit-box-bottom .workspace-commit-avatar {
  grid-column: 1;
  grid-row: 1 / span 2;
  margin-top: 0.1rem;
}

.workspace-commit-box-bottom .workspace-commit-author strong {
  grid-column: 2;
  grid-row: 1;
  align-self: center;
}

.workspace-commit-box-bottom .workspace-commit-ai-wrap {
  grid-column: 3;
  grid-row: 1;
  justify-self: end;
}

.workspace-commit-box-bottom .workspace-commit-options-button {
  grid-column: 4;
  grid-row: 1;
  justify-self: end;
}

.workspace-commit-box-bottom .workspace-commit-options-button {
  border-radius: 6px;
  padding: 3px 10px;
}

.workspace-commit-box-bottom .workspace-commit-ai-button {
  border-radius: 6px 0 0 6px;
  padding: 3px 10px;
}

.workspace-commit-box-bottom .workspace-commit-ai-more-button {
  border-radius: 0 6px 6px 0;
  padding: 3px 8px;
}

.workspace-commit-box-bottom textarea {
  grid-column: 2 / 5;
  grid-row: 2;
  min-height: 4.1rem;
  resize: vertical;
}

.workspace-commit-box-bottom .workspace-commit-options {
  grid-column: 2 / 5;
}

.workspace-commit-box-bottom .workspace-commit-message {
  grid-column: 2 / 5;
}

.workspace-commit-box-bottom footer {
  grid-column: 2 / 5;
}

.workspace-commit-author {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.6rem;
}

.workspace-commit-avatar {
  width: 1.9rem;
  height: 1.9rem;
  display: grid;
  place-items: center;
  border-radius: 999px;
  background: #d4d4d4;
  color: #fff;
}

.workspace-commit-author strong {
  min-width: 0;
  overflow: hidden;
  color: var(--text-heading);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-commit-ai-wrap {
  position: relative;
  display: inline-flex;
  align-items: stretch;
  gap: 0;
  border-radius: 6px;
  background: rgba(37, 99, 235, 0.1);
  box-shadow: inset 0 0 0 1px rgba(37, 99, 235, 0.08);
  overflow: visible;
}

.workspace-commit-ai-button,
.workspace-commit-ai-more-button,
.workspace-commit-options-button {
  border: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-weight: 600;
}

.workspace-commit-ai-button {
  background: transparent;
  color: var(--text-secondary);
}

.workspace-commit-ai-more-button {
  min-width: 2rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-left: 1px solid rgba(37, 99, 235, 0.12);
  color: var(--text-secondary);
  line-height: 1;
}

.workspace-commit-ai-settings-icon {
  width: 0.95rem;
  height: 0.95rem;
  flex: 0 0 auto;
}

.workspace-commit-ai-more-button.open {
  background: rgba(37, 99, 235, 0.14);
  color: #1d4ed8;
}

.workspace-commit-ai-button:hover:not(:disabled),
.workspace-commit-ai-more-button:hover:not(:disabled) {
  background: rgba(37, 99, 235, 0.08);
}

.workspace-commit-options-button:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
}

.workspace-commit-ai-button:disabled,
.workspace-commit-ai-more-button:disabled,
.workspace-commit-options-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.workspace-commit-ai-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 0.45rem);
  z-index: 70;
  width: 16.8rem;
  display: grid;
  gap: 0.65rem;
  padding: 0.68rem;
  border: 1px solid rgba(158, 142, 122, 0.24);
  border-radius: 0.9rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 0.85rem 2.1rem rgba(66, 56, 45, 0.18);
}

.workspace-commit-ai-menu-section {
  display: grid;
  gap: 0.48rem;
}

.workspace-commit-ai-menu-section + .workspace-commit-ai-menu-section {
  padding-top: 0.62rem;
  border-top: 1px solid rgba(158, 142, 122, 0.14);
}

.workspace-commit-ai-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  min-height: 1.55rem;
  padding: 0 0.08rem;
}

.workspace-commit-ai-menu-title {
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 900;
  letter-spacing: -0.01em;
}

.workspace-commit-ai-menu-current {
  max-width: 7rem;
  overflow: hidden;
  padding: 0.18rem 0.48rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-commit-ai-option-grid {
  display: grid;
  gap: 0.32rem;
}

.workspace-commit-ai-option-grid.prefix-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.workspace-commit-ai-option-grid.language-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.workspace-commit-ai-option {
  width: 100%;
  min-width: 0;
  min-height: 2.05rem;
  display: grid;
  grid-template-columns: 1rem minmax(0, 1fr);
  align-items: center;
  gap: 0.28rem;
  padding: 0 0.52rem;
  border: 1px solid transparent;
  border-radius: 0.58rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 820;
  text-align: left;
}

.workspace-commit-ai-option-check {
  color: var(--primary-hover);
  font-weight: 900;
  line-height: 1;
  text-align: center;
}

.workspace-commit-ai-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-commit-ai-option:hover,
.workspace-commit-ai-option.active {
  transform: none;
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(184, 149, 106, 0.12);
  box-shadow: none;
}

.workspace-commit-ai-option.active {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text-heading);
  font-weight: 900;
}

.workspace-commit-box textarea {
  width: 100%;
  min-height: 4.4rem;
  resize: vertical;
  padding: 0.3rem 0.5rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.55rem;
  background: #fff;
  color: var(--text-heading);
  font: inherit;
  /* font-weight: 700; */
  outline: none;
}
.workspace-commit-box textarea::placeholder {
  color: var(--text-muted);
  font-weight: 400;
}

.workspace-commit-options {
  display: none;
  gap: 0.42rem;
  margin-top: 0.55rem;
}

.workspace-commit-options.open {
  display: grid;
}

.workspace-commit-options label {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 500;
}

.workspace-commit-message {
  max-height: 5.5rem;
  overflow: auto;
  margin: 0.55rem 0 0;
  padding: 0.55rem 0.65rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
}

.workspace-commit-box footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.65rem;
  margin-top: 0.7rem;
}

.workspace-commit-box footer span {
  margin-right: auto;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.workspace-commit-box footer button {
  min-width: 4.8rem;
  height: 2rem;
  line-height: 2rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: none;
  color: var(--text-secondary);
  font-weight: 850;
  padding: 0;
}

.workspace-commit-box footer button.primary {
  border-color: rgba(43, 109, 255, 0.35);
  background: #2b6dff;
  color: #fff;
}

.workspace-commit-box footer button:disabled {
  opacity: 0.58;
  cursor: not-allowed;
}

.git-tree-error {
  color: var(--danger);
}

.git-commit-card-body-wrap,
.commit-card-toggle,
.commit-card-toggle-icon {
  will-change: transform, opacity, grid-template-rows;
}

@keyframes gitTreeSpin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

@keyframes gitTreeShimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@keyframes gitLogAnchorFlash {
  0%,
  100% {
    background: transparent;
  }
  50% {
    background: rgba(43, 109, 255, 0.16);
  }
}

.git-tree-project-skeleton {
  display: grid;
  grid-template-columns: 2.55rem minmax(0, 1fr);
  gap: 0.6rem;
  align-items: center;
  padding: 0.65rem 0.8rem 0.65rem 0.95rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
}
.skeleton-icon {
  width: 2.55rem;
  height: 2.55rem;
  border-radius: 50%;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0.08),
    rgba(184, 149, 106, 0.18),
    rgba(184, 149, 106, 0.08)
  );
  background-size: 200% 100%;
  animation: gitTreeShimmer 1.4s ease-in-out infinite;
}
.skeleton-lines {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.skeleton-line {
  height: 0.7rem;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0.08),
    rgba(184, 149, 106, 0.18),
    rgba(184, 149, 106, 0.08)
  );
  background-size: 200% 100%;
  animation: gitTreeShimmer 1.4s ease-in-out infinite;
}
.skeleton-line-title {
  width: 60%;
}
.skeleton-line-badge {
  width: 35%;
}

/* Branch tree visual refinement */
.branch-panel {
  padding: 0.28rem 0.2rem 0.42rem;
  background: transparent;
  box-shadow: none;
}

.remote-branches {
  background: transparent;
}

.branch-section-title {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--text-faint) !important;
  font-size: var(--text-sm);
  font-weight: 850;
  padding: 0 0.4rem 0.12rem;
  cursor: default;
}

.branch-section-toggle {
  width: 100%;
  min-height: 1.65rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  box-shadow: none;
  text-align: left;
}

.branch-section-toggle:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  box-shadow: none;
  color: var(--primary-hover) !important;
}

.branch-section-toggle-icon {
  width: 0.78rem;
  height: 0.78rem;
  flex: 0 0 auto;
  transform: rotate(-90deg);
  transform-origin: center;
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.branch-section-toggle.expanded .branch-section-toggle-icon {
  transform: rotate(0deg);
}

.branch-section-body {
  display: grid;
  grid-template-rows: 0fr;
  overflow: hidden;
  opacity: 0;
  transform: translateY(-0.2rem);
  pointer-events: none;
  transition:
    grid-template-rows 220ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 180ms ease,
    transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.branch-section-body.open {
  grid-template-rows: 1fr;
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

.branch-section-body-inner {
  min-height: 0;
  overflow: hidden;
}

.branch-tree {
  gap: 0.02rem;
}

.branch-folder {
  color: rgba(74, 65, 54, 0.92);
  font-weight: 800;
}

.branch-leaf {
  color: rgba(74, 65, 54, 0.78);
  font-weight: 680;
}

.branch-prefix {
  flex: 0 0 0.95rem;
  width: 0.95rem;
  min-width: 0.95rem;
  color: rgba(184, 149, 106, 0.92);
  font-size: 11.5px;
  transition: transform 180ms ease;
}

.branch-prefix.expanded {
  transform: rotate(90deg);
}

.branch-name-text {
  padding: 0 !important;
  line-height: 1.15;
}

.branch-collapse-enter-active,
.branch-collapse-leave-active,
:deep(.branch-collapse-enter-active),
:deep(.branch-collapse-leave-active) {
  overflow: hidden;
  transition:
    max-height 560ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 420ms ease,
    transform 560ms cubic-bezier(0.22, 1, 0.36, 1);
}

.branch-collapse-enter-from,
.branch-collapse-leave-to,
:deep(.branch-collapse-enter-from),
:deep(.branch-collapse-leave-to) {
  max-height: 0;
  opacity: 0;
  transform: translateY(-0.2rem);
}

.branch-collapse-enter-to,
.branch-collapse-leave-from,
:deep(.branch-collapse-enter-to),
:deep(.branch-collapse-leave-from) {
  max-height: 80rem;
  opacity: 1;
  transform: translateY(0);
}

/* BranchTree 是 render function 子组件，scoped 样式需要穿透到组件内部节点 */
:deep(.branch-node button),
:deep(.branch-leaf) {
  width: 100%;
  min-height: 1.55rem;
  display: grid;
  grid-template-columns: 0.95rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.6rem;
  border: 0;
  border-radius: 0.46rem;
  background: transparent;
  box-shadow: none;
  padding: 0.2rem 0.42rem 0.2rem
    calc(0.42rem + var(--branch-level, 0) * 0.82rem);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.01em;
  text-align: left;
  overflow: hidden;
  transition:
    background-color 160ms ease,
    color 160ms ease,
    box-shadow 160ms ease,
    transform 160ms ease;
  cursor: default;
}

:deep(.branch-node button:hover:not(:disabled)),
:deep(.branch-leaf:hover:not(:disabled)) {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  box-shadow: none;
  color: var(--primary-hover);
}

:deep(.branch-folder) {
  font-weight: 800;
  color: rgba(74, 65, 54, 0.92);
}

:deep(.branch-leaf) {
  min-width: 0;
  color: rgba(74, 65, 54, 0.78);
  font-weight: 680;
}

:deep(.branch-node button.active),
:deep(.branch-leaf.active) {
  border-radius: 0.46rem;
  background: rgba(184, 149, 106, 0.18);
  color: var(--text-heading);
  font-weight: 850;
  /* box-shadow: inset 0.16rem 0 0 var(--primary); */
}

:deep(.branch-prefix) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.08rem;
  min-width: 1.08rem;
  height: 1.08rem;
  border-radius: 999px;
  padding: 0 !important;
  color: rgba(184, 149, 106, 0.94);
  font-size: 12px;
  font-weight: 900;
  line-height: 1;
  vertical-align: middle;
  transition:
    transform 160ms ease,
    background-color 160ms ease,
    box-shadow 160ms ease,
    color 160ms ease,
    opacity 160ms ease;
}

:deep(.branch-leaf.active .branch-prefix) {
  /* background: radial-gradient(
    circle at 35% 30%,
    rgba(255, 255, 255, 0.98),
    rgba(255, 244, 227, 0.9) 52%,
    rgba(205, 158, 88, 0.98) 100%
  ); */
  /* color: #fff;
  box-shadow:
    0 0 0 1px rgba(184, 149, 106, 0.36),
    0 0 0 4px rgba(184, 149, 106, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.8); */
  transform: scale(1.08);
  text-shadow: 0 1px 0 rgba(122, 88, 43, 0.35);
}

:deep(.branch-toggle-icon) {
  width: 0.78rem;
  height: 0.78rem;
  transform: rotate(-90deg);
  transform-origin: center;
  transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
}

:deep(.branch-prefix.expanded .branch-toggle-icon) {
  transform: rotate(0deg);
}

:deep(.branch-children) {
  position: relative;
  display: grid;
  grid-template-rows: 1fr;
  overflow: hidden;
  margin-left: 0.48rem;
  padding-left: 0.48rem;
  border-left: 1px solid rgba(184, 149, 106, 0.18);
  transform-origin: top;
  will-change: grid-template-rows, opacity, transform;
  transition: all 0.2s linear;
}

:deep(.branch-children-inner) {
  min-height: 0;
  overflow: hidden;
}

:deep(.branch-name-text) {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  padding: 0 !important;
  line-height: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:deep(.branch-divergence-badge) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.18rem;
  min-width: 2.35rem;
  height: 1.2rem;
  padding: 0 0.38rem;
  border-radius: 0.32rem;
  background: rgba(74, 65, 54, 0.36);
  color: #fff;
  font-size: 11.5px;
  font-weight: 850;
  line-height: 1;
  white-space: nowrap;
}

:deep(.branch-divergence-ahead),
:deep(.branch-divergence-behind) {
  display: inline-flex;
  align-items: center;
  gap: 0.04rem;
}

/* @media (max-width: 1500px) {
  .git-tree-actions {
    gap: 8px;
  }
  .git-tree-projects {
    width: 21rem;
  }
  .git-tree-nav {
    width: 12.5rem;
  }
  .git-detail-split {
    grid-template-columns: var(--detail-file-width, 19rem) 0.45rem minmax(
        0,
        1fr
      );
  }
  .branch-badge {
    max-width: 8rem;
  }
  .git-log-head,
  .git-log-row {
    --log-desc-width: 13rem;
    --log-hash-width: 5.6rem;
    --log-author-width: 9rem;
    --log-date-width: 6.6rem;
  }
} */

/* 版本详情弹窗 */
.commit-analysis-modal {
  width: min(40rem, 92vw);
  min-height: 0;
}

.commit-analysis-body {
  display: grid;
  gap: 0.55rem;
  max-height: 60vh;
  overflow: auto;
  padding: 0.25rem 0 0.5rem;
}

.commit-analysis-row {
  display: grid;
  grid-template-columns: 5.5rem minmax(0, 1fr);
  gap: 0.6rem;
  align-items: start;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  line-height: 1.5;
}

.commit-analysis-row span {
  color: var(--text-muted);
  font-weight: 850;
}

.commit-analysis-row b {
  min-width: 0;
  color: var(--text-heading);
  font-weight: 800;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.commit-analysis-jump {
  color: #2b6dff;
  font-weight: 850;
  text-decoration: none;
  cursor: pointer;
  border-bottom: 1px dashed rgba(43, 109, 255, 0.45);
  transition:
    color 140ms ease,
    border-color 140ms ease;
}

.commit-analysis-jump:hover {
  color: var(--primary-hover);
  border-bottom-color: rgba(43, 109, 255, 0.9);
}

.commit-analysis-parent-list {
  display: grid;
  gap: 0.35rem;
  padding: 0.6rem 0.7rem;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.7rem;
  background: rgba(255, 255, 255, 0.62);
}

.commit-analysis-parent {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
}

.commit-analysis-parent span {
  color: var(--text-muted);
  font-family: var(--font-mono);
}

.commit-analysis-parent b {
  color: var(--text-heading);
  font-weight: 800;
}

.commit-analysis-narrative {
  margin: 0.75rem 0 0;
  padding: 0.7rem 0.8rem;
  border: 1px solid rgba(43, 109, 255, 0.2);
  border-radius: 0.7rem;
  background: linear-gradient(
    135deg,
    rgba(237, 245, 255, 0.92),
    rgba(255, 255, 255, 0.72)
  );
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 780;
  line-height: 1.6;
}

/* ===== 打标（commit marks）===== */
.commit-mark-dot {
  display: inline-block;
  width: 0.8rem;
  height: 0.8rem;
  min-width: 0.8rem;
  border-radius: 999px;
  margin-right: 0.35rem;
  vertical-align: middle;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72) inset;
}

.commit-mark-list-modal {
  width: min(34rem, 92vw);
}

.commit-mark-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.9rem;
}

.commit-mark-header h3 {
  margin: 0;
}

.commit-mark-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.55rem;
}

.commit-mark-add-button {
  height: 2rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(43, 109, 255, 0.35);
  border-radius: 0.55rem;
  background: #2b6dff;
  color: #fff;
  box-shadow: none;
  font-weight: 850;
}

.commit-mark-add-button:hover:not(:disabled) {
  transform: none;
  box-shadow: 0 0.3rem 0.7rem rgba(43, 109, 255, 0.16);
}

.commit-mark-close-button {
  width: 1.9rem;
  height: 1.9rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 21.5px;
  line-height: 1;
}

.commit-mark-close-button:hover {
  background: rgba(184, 149, 106, 0.14);
  color: var(--text-heading);
}

.commit-mark-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin-bottom: 0.7rem;
  padding: 0.4rem 0.65rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 999px;
  background: rgba(246, 241, 233, 0.8);
}

.commit-mark-search span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
}

.commit-mark-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
}

.commit-mark-list {
  max-height: 18rem;
  overflow: auto;
  border: 1px solid rgba(158, 142, 122, 0.18);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.76);
}

.commit-mark-item {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.6rem;
  min-height: 2.4rem;
  padding: 0.4rem 0.7rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.1);
  color: var(--text);
}

.commit-mark-item:last-child {
  border-bottom: none;
}

.commit-mark-item:hover {
  background: rgba(184, 149, 106, 0.08);
}

.commit-mark-info {
  min-width: 0;
  display: grid;
  gap: 0.12rem;
}

.commit-mark-hash {
  font-family: var(--font-mono);
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 850;
}

.commit-mark-subject {
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.commit-mark-remark {
  min-width: 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 650;
  font-style: italic;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.commit-mark-delete-button {
  height: 1.8rem;
  padding: 0 0.65rem;
  border: 1px solid rgba(185, 67, 53, 0.24);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.88);
  color: #b94335;
  box-shadow: none;
  font-weight: 850;
  font-size: var(--text-xs);
}

.commit-mark-delete-button:hover {
  transform: none;
  background: rgba(185, 67, 53, 0.1);
  color: #a33722;
}

.commit-mark-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  flex: 0 0 auto;
}

.commit-mark-jump-button {
  height: 1.8rem;
  padding: 0 0.65rem;
  border: 1px solid rgba(43, 109, 255, 0.28);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.88);
  color: #2b6dff;
  box-shadow: none;
  font-weight: 850;
  font-size: var(--text-xs);
}

.commit-mark-jump-button:hover {
  transform: none;
  background: rgba(43, 109, 255, 0.08);
  color: #1d4ed8;
}

.commit-mark-empty {
  padding: 1.2rem 1rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 700;
  text-align: center;
}

.commit-mark-create-modal {
  width: min(32rem, 92vw);
}

.commit-mark-remark-field {
  align-items: flex-start;
}

.commit-mark-remark-field > span {
  padding-top: 0.45rem;
}

.commit-mark-remark-field textarea {
  min-width: 0;
  width: 100%;
  min-height: 3.4rem;
  resize: vertical;
  padding: 0.45rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.55rem;
  background: rgba(255, 255, 255, 0.76);
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
  outline: none;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72);
}

.commit-mark-remark-field textarea::placeholder {
  color: var(--text-muted);
  font-weight: 600;
}

.commit-mark-color-field {
  display: grid;
  grid-template-columns: 7.5rem minmax(0, 1fr);
  align-items: center;
  gap: 0.55rem;
  margin-bottom: 0.9rem;
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 800;
}

.commit-mark-color-options {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.commit-mark-color-option {
  width: 1.7rem;
  height: 1.7rem;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 999px;
  box-shadow: none;
  cursor: pointer;
  transition:
    transform 140ms ease,
    border-color 140ms ease;
}

.commit-mark-color-option:hover {
  transform: scale(1.1);
}

.commit-mark-color-option.active {
  border-color: #fff;
  box-shadow: 0 0 0 2px rgba(74, 65, 54, 0.42);
}

.commit-mark-color-preview {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: -0.2rem 0 0.7rem 8.05rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
}

/* ===== 两点筛查（commit range）===== */
.commit-range-modal {
  width: min(44rem, 94vw);
}

.commit-range-desc {
  margin: -0.35rem 0 1rem;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  line-height: 1.55;
}

.commit-range-desc-hint {
  margin: -0.65rem 0 1rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.commit-range-fields {
  display: grid;
  gap: 0.2rem;
}

.commit-range-field {
  align-items: flex-start;
  margin-bottom: 0.85rem;
}

.commit-range-field > span {
  padding-top: 0.5rem;
}

.commit-range-select {
  position: relative;
  min-width: 0;
}

.commit-range-trigger {
  width: 100%;
  min-width: 0;
  min-height: 2.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
  padding: 0 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 0.72rem;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.92),
    rgba(249, 244, 236, 0.92)
  );
  color: var(--text-heading);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 850;
  text-align: left;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.82),
    0 0.15rem 0.45rem rgba(128, 102, 73, 0.06);
}

.commit-range-trigger:hover:not(:disabled),
.commit-range-select.open .commit-range-trigger {
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(
    180deg,
    rgba(255, 249, 240, 0.98),
    rgba(255, 255, 255, 0.96)
  );
  color: var(--primary-hover);
}

.commit-range-trigger:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}

.commit-range-trigger-text {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 两点端点的颜色点：起点 / 终点各一色，与自动打标颜色一致。 */
.commit-range-trigger-dot,
.commit-range-option-dot {
  display: inline-block;
  width: 0.62rem;
  height: 0.62rem;
  min-width: 0.62rem;
  border-radius: 999px;
  margin-right: 0.3rem;
  vertical-align: middle;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72) inset;
}

.commit-range-trigger-icon {
  width: 0.82rem;
  height: 0.82rem;
  flex: 0 0 auto;
  color: var(--text-muted);
  transition: transform 160ms ease;
}

.commit-range-select.open .commit-range-trigger-icon {
  transform: rotate(180deg);
}

.commit-range-popover {
  min-width: 100%;
}

.commit-range-option-list {
  max-height: 15rem;
}

.commit-range-loading-more {
  padding: 0.5rem 0.8rem 0.6rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 750;
  text-align: center;
}

.commit-range-option {
  width: 100%;
  min-height: 2.15rem;
  display: grid;
  grid-template-columns: 4.6rem minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.55rem;
  padding: 0 0.7rem;
  border: 0;
  border-radius: 0.6rem;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 760;
  text-align: left;
}

.commit-range-option:hover:not(:disabled),
.commit-range-option.active {
  transform: none;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
  box-shadow: none;
}

.commit-range-option.active {
  background: rgba(43, 109, 255, 0.12);
  color: var(--text-heading);
  font-weight: 850;
}

.commit-range-option-hash {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.commit-range-option-subject {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.commit-range-option-date {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
  white-space: nowrap;
}

.commit-range-hint {
  margin: 0.15rem 0 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid rgba(43, 109, 255, 0.18);
  border-radius: 0.65rem;
  background: linear-gradient(
    135deg,
    rgba(237, 245, 255, 0.92),
    rgba(255, 255, 255, 0.72)
  );
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 780;
  line-height: 1.55;
}

/* history 中带标记的 commit 行，整行按标记颜色高亮。
   背景使用不透明色（混合到固定浅色底），避免底层图谱（graph-layer）透过半透明背景露出，
   与选中态（active）使用的不透明背景保持一致。 */
.git-log-row.commit-marked {
  /* background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 18%, #ffffff); */
}
.git-log-row.commit-marked .graph-lines {
  background: color-mix(in srgb, var(--commit-mark-color) 18%, transparent);
}
.git-log-row.commit-marked .desc,
.git-log-row.commit-marked .hash,
.git-log-row.commit-marked .author,
.git-log-row.commit-marked .date {
  background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 18%, #ffffff);
}
.git-log-row.commit-marked:hover:not(:disabled) {
  /* background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 26%, #ffffff); */
}
.git-log-row.commit-marked:hover:not(:disabled) .desc,
.git-log-row.commit-marked:hover:not(:disabled) .hash,
.git-log-row.commit-marked:hover:not(:disabled) .author,
.git-log-row.commit-marked:hover:not(:disabled) .date {
  background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 26%, #ffffff);
}
.git-log-row.commit-marked.active {
  /* background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 30%, #ffffff); */
}
.git-log-row.commit-marked.active:not(:disabled) .graph-lines {
  background: color-mix(in srgb, var(--commit-mark-color) 30%, transparent);
}
.git-log-row.commit-marked.active:not(:disabled) .desc,
.git-log-row.commit-marked.active:not(:disabled) .hash,
.git-log-row.commit-marked.active:not(:disabled) .author,
.git-log-row.commit-marked.active:not(:disabled) .date {
  background: color-mix(in srgb, var(--commit-mark-color, #2b6dff) 30%, #ffffff);
}

/* ---------------------------------------------------------------------------
   左侧项目分组
   与 agent 模块左侧项目列表共用同一份分组数据（workspace.json 的 groups +
   项目上的 groupId），因此两侧的分组、组内项目与顺序一一对应。
   层次：分组标题（第 0 级）→ 项目行（第 1 级）。
   没有自定义分组时不渲染任何分组标题，维持原有扁平列表观感。
   --------------------------------------------------------------------------- */
.git-tree-project-group {
  display: flex;
  flex-direction: column;
}

.git-tree-project-group + .git-tree-project-group {
  margin: 0.35rem auto 0 auto;
  width: 91%;
}

.git-tree-project-group-header {
  display: flex;
  align-items: center;
  gap: 0.1rem;
  min-height: 1.75rem;
  padding: 0.1rem 0.5rem 0.1rem 0.6rem;
  border-radius: 7px;
  transition: background 0.15s ease;
}

.git-tree-project-group-header:hover {
  background: rgba(184, 149, 106, 0.08);
}

/* 折叠箭头：与项目行的折叠控件保持同一套尺寸（盒 1.45rem / 图标 0.8rem）。 */
.git-tree-project-group-chevron {
  flex-shrink: 0;
  width: 1.45rem;
  height: 1.45rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 4px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  padding: 0;
}

.git-tree-project-group-chevron:hover {
  transform: none;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-secondary);
  box-shadow: none;
}

.git-tree-project-group-chevron svg {
  width: 0.8rem;
  height: 0.8rem;
  transition: transform 0.18s ease;
}

.git-tree-project-group-chevron svg.collapsed {
  transform: rotate(-90deg);
}

.git-tree-project-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  border: 0;
  border-radius: 4px;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 750;
  letter-spacing: 0.02em;
  padding: 0;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.git-tree-project-group-name:hover {
  transform: none;
  color: var(--text-heading);
  box-shadow: none;
}

/* 分组 tag：提示该行是「分组」而不是项目，配色避开品牌暖棕与 worktree 绿。 */
.git-tree-project-group-tag {
  flex-shrink: 0;
  padding: 0.08rem 0.34rem;
  border: 1px solid rgba(108, 92, 168, 0.24);
  border-radius: 999px;
  background: rgba(108, 92, 168, 0.1);
  color: #6c5ca8;
  font-size: 9.5px;
  font-weight: 850;
  letter-spacing: 0.02em;
  line-height: 1.2;
}

.git-tree-project-group-count {
  flex-shrink: 0;
  margin-left: 5px;
  padding: 0 0.35rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1.5;
}

/* 分组内的项目行内缩：高亮色带明显窄于分组标题，形成「分组 → 项目」的从属层次。
   用 margin-left + 等量收窄 width 的方式内缩，保持文字起始位置与内边距不变。 */
.git-tree-project.is-grouped {
  width: calc(100% - 1.35rem);
  margin-left: 1.35rem;
  padding-right: 0.55rem;
}

.git-tree-project-group-empty {
  margin: 0 0 0.35rem 1.1rem;
  padding-left: 1.95rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1.5;
}

/* 「未分组」区段与自定义分组之间的分隔线。
   复用 agent 模块侧栏的暖棕低透明度渐变，两端淡出，只作区段暗示。 */
.git-tree-project-group-separator {
  width: 95%;
  height: 2px;
  margin: 15px auto 8px auto;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0) 0%,
    rgba(184, 149, 106, 0.2) 20%,
    rgba(184, 149, 106, 0.34) 50%,
    rgba(184, 149, 106, 0.2) 80%,
    rgba(184, 149, 106, 0) 100%
  );
}

</style>

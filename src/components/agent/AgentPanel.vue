<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { toRaw } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { bridgeClient, isIpcAvailable } from "@/bridge/client";
import { isAbsolutePathLike, toRelativePath } from "@/utils/path-compat";
import { usePlatformCapabilities } from "@/composables/usePlatformCapabilities";
import { AgentErrors } from "@shared/agents/errors";
import { INTRODUCTION_URL } from "@shared/config/endpoints";
import type {
  AgentArchivedSessionDetail,
  AgentArchivedSessionMeta,
  AgentChildSession,
  AgentConfig,
  AgentSession,
  AgentSessionMeta,
  AgentTrustDepth,
  ChatMessage,
  MessageAttachment,
  ModelProfile,
  ModelReasoningEffort,
  ParallelRequirementGroup,
  ProjectGroup,
  ProjectPresetTask,
  SlashChipMeta,
  TokenUsage,
  WorkspaceProject,
} from "@shared/agents/types";
import type { AgentApprovalRequestPayload } from "@shared/bridge/ipc";
import {
  BROWSER_ASPECT_RATIO_OPTIONS,
  findBrowserAspectRatioOption,
  type BrowserAspectRatioOption,
} from "@shared/agents/browser-aspect-ratios";
import {
  DEFAULT_MODEL_CONTEXT_LENGTH,
  getActiveModel,
  parseModelRequestParams,
} from "@shared/agents/types";
import type { AppLocale } from "@/i18n";
import {
  translateError,
  translateSessionTitle,
  unwrapErrorMessage,
} from "@/i18n/utils/translate";
import AgentSettingsModal from "@/components/agent/AgentSettingsModal.vue";
import AgentModelInit from "@/components/agent/AgentModelInit.vue";
import ImagePreviewModal from "@/components/agent/ImagePreviewModal.vue";
import AgentConfirmModals from "@/components/agent/AgentConfirmModals.vue";
import ChatMessageList from "@/components/agent/ChatMessageList.vue";
import MessageAttachments from "@/components/agent/MessageAttachments.vue";
import MessageContent from "@/components/agent/MessageContent.vue";
import MarkdownParseModal from "@/components/agent/MarkdownParseModal.vue";
import TechnicalDocSinkModal from "@/components/agent/TechnicalDocSinkModal.vue";
import FloatingTooltip from "@/components/agent/FloatingTooltip.vue";
import ProjectSidebar from "./ProjectSidebar.vue";
import ProjectSkillsModal from "./ProjectSkillsModal.vue";
import PluginMarketModal from "./PluginMarketModal.vue";
import ProjectPresetTasksModal from "./ProjectPresetTasksModal.vue";
import ChatContextBar from "./ChatContextBar.vue";
import CodeReviewModal from "./CodeReviewModal.vue";
import CodeReviewResultPreviewModal from "./CodeReviewResultPreviewModal.vue";
import MessageAnchorsNav from "./MessageAnchorsNav.vue";
import ChatComposer from "./ChatComposer.vue";
import type {
  GitCommitGenerationOptions,
  GitCommitShortcutPayload,
  SlashMcpItem,
  SlashSkillItem,
} from "./chat-composer-types";
import type { SkillMeta } from "@shared/agents/skill-types";
import type { McpServerSummary } from "@shared/agents/mcp-types";
import ProjectTerminalPanel from "./ProjectTerminalPanel.vue";
import ProjectFileViewerPanel from "./ProjectFileViewerPanel.vue";
import ProjectCodeEditor from "./ProjectCodeEditor.vue";
import GitControlPanel from "./GitControlPanel.vue";
import CliAgentPanel from "./CliAgentPanel.vue";
import type { CoreAgentMode } from "@shared/agents/types";
import { resolveProjectCoreAgent } from "@shared/agents/types";
import {
  routeCliToolIntent,
  CLI_TOOL_INTENT_HINT,
  type CliBuiltinToolHandlers,
} from "./cli-tool-router";
import {
  imageItemFromAttachment,
  useImagePreview,
} from "@/composables/useImagePreview";
import { useToast } from "@/composables/useToast";
import { useBackgroundMusic } from "@/composables/useBackgroundMusic";
import { useFloatingTooltip } from "@/composables/useFloatingTooltip";
import {
  type PendingAttachment,
  discardEditingReplacedAttachments,
  extractClipboardFiles,
  extractClipboardImageFiles,
  readClipboardAsAttachments,
  readFilesAsAttachments,
  revokeAttachmentPreviews,
  toMessageAttachments,
  toPendingAttachments,
} from "@/utils/attachments";
import { useProcessStream } from "@/bridge/runtime/process-store";
import {
  collectAiChangeLinesFromProcessBlocks,
  fileChangesFromProcessBlocks,
  fileChangesFromRecords,
  mergeFileChangeItems,
} from "@/utils/file-changes";
import type { FileChangeRecord } from "@shared/agents/types";
import { attachmentFileType, formatBytes } from "@shared/agents/attachments";
import { folderBaseName, normalizeDirPath, parentDirPath, resolveFinalTargetPath } from "@/utils/project-path";
import { repositoryNameFromUrl } from "@shared/agents/clone-url";
import {
  buildUserMessageAnchorPreview,
  userMessageAnchorId,
} from "@/utils/message-anchors";
import { sleep } from "@/utils/async";
import { useChatScroll } from "@/composables/agent/useChatScroll";
import {
  OPEN_BUILTIN_CODE_EDITOR_EVENT,
  requestOpenBuiltinCodeEditor,
  takePendingBuiltinCodeEditorTarget,
  type BuiltinCodeEditorTarget,
} from "@/composables/useBuiltinCodeEditor";
import { requestOpenDocument } from "@/composables/useDocumentNavigation";
import {
  OPEN_AGENT_SESSION_EVENT,
  takePendingAgentSessionTarget,
  type PendingAgentSessionTarget,
} from "@/composables/useAgentSessionNavigation";

const i18n = useI18n({ useScope: "global" });
const { t } = i18n;
/**
 * 平台能力（截图 / 划词翻译等）。
 *
 * 截图、滚动截屏整块依赖 macOS 专有途径（screencapture / CGEventTap / osascript），
 * Windows 上尚未实现，入口直接隐藏，避免用户点了没反应。
 */
const { canScreenshot, canSelectionTranslate } = usePlatformCapabilities();
/**
 * 会话区背景音乐按钮的显示开关（默认显示）。
 * 背景音乐是应用级单例，但「全局」只在窗口内成立：多开的窗口（顶部「打开新窗口」）
 * 各自独立创建 `<audio>`，都播就会多路音乐叠加。因此 App.vue 按 windowNumber 决定
 * 只有窗口 1 负责播放，并通过这个 prop 让窗口 2+ 连按钮一起隐藏。
 */
const props = withDefaults(
  defineProps<{
    /** 是否显示并启用会话区音乐按钮（仅窗口 1 为 true）。 */
    musicEnabled?: boolean;
  }>(),
  { musicEnabled: true },
);
const emit = defineEmits<{
  "agent-reply-completed": [sessionId: string];
  /** ask-me 卡片弹出：任务没跑完、等用户决策（用于系统推送，与回复完成同一条链路）。 */
  "agent-ask-pending": [sessionId: string];
  "agent-busy-changed": [busy: boolean];
  "parallel-requirement-queue-running-changed": [running: boolean];
  "parallel-panel-open-changed": [open: boolean];
  "code-review-executing-changed": [executing: boolean];
}>();

const sessions = ref<AgentSessionMeta[]>([]);
const projects = ref<WorkspaceProject[]>([]);
const projectGroups = ref<ProjectGroup[]>([]);
/** 通过「+ 分组」创建项目时的目标分组 id；普通添加项目为空 */
const pendingNewProjectGroupId = ref("");
const activeProjectId = ref("");
const currentSession = ref<AgentSession | null>(null);
const agentInitialLoading = ref(true);
const mainSessionDetailLoading = ref(false);
const currentRoundTokenUsage = ref<TokenUsage | undefined>(undefined);
const input = ref("");
const pendingSessionIds = ref<string[]>([]);
/**
 * 「当前这一轮任务」的计时起点（sessionId → 毫秒时间戳）。
 *
 * 必须存在这里、而不是由计时器组件自己用 `Date.now()` 起算：
 * 组件实例的生命周期跟着 DOM 走，切换 session 会把进行中的消息卡片卸载，
 * 切回来重新挂载就又从 0 开始计——而任务其实一直在跑。
 * 挂在这里之后，计时起点与「哪一轮任务」绑定，与组件是否在场无关，
 * 因此中途切走再切回来能接着之前的秒数继续走。
 *
 * 写入时机与 `markSessionPending` 同步（发送 / 编辑重发 / 断电恢复）；
 * 清理时机与 `unmarkSessionPending` 同步，故不会跨轮残留。
 */
const turnStartedAtBySession = ref<Record<string, number>>({});
/**
 * 「本轮已经投递过补充提示词 / 已请求立即结束」的会话账本（sessionId → true）。
 *
 * 与计时起点同源同寿命：状态条上的两个按钮是「这一轮」的结论态，
 * 而状态条的宿主组件会随会话切换重挂载 —— 存在组件里，切走再切回来按钮就退回未点过，
 * 用户会怀疑补充到底有没有交上去。清理时机与 `unmarkSessionPending` 一致。
 */
const turnSupplementedBySession = ref<Record<string, boolean>>({});
const turnFinishingBySession = ref<Record<string, boolean>>({});
const sessionPendingSnapshots = new Map<string, AgentSession>();
/**
 * 已在前端删除的子会话 id。
 *
 * 删除子会话时后端会 abort 它的回合；abort 之后 sendSideChatMessage 的 catch 仍会带着
 * 内存里的旧 childSession 回写缓存（updateCachedParentChildSession），把刚删掉的子会话
 * 重新塞回 currentSession / sessionCache / sessionPendingSnapshots。
 * 这里登记 id 用来丢弃这些迟到的回写，回合结束（unmarkSessionPending）时清理。
 */
const deletedChildSessionIds = new Set<string>();
const requestedAbortSessionIds = new Set<string>();
const error = ref("");
const settingsError = ref("");
const settingsSuccess = ref("");
const savingConfig = ref(false);
const showSettings = ref(false);
const showAddProject = ref(false);
const codegraphInitDialogOpen = ref(false);
const codegraphInitBusy = ref(false);
const codegraphInitCancelRequested = ref(false);
const codegraphInitError = ref("");
const codegraphInitRootPath = ref("");
const codegraphInitProjectId = ref("");
const CODEGRAPH_INIT_REMINDER_STORAGE_KEY =
  "8-forge-ai-codegraph-init-reminder-dismissed-by-project";
// 记录"创建项目后正在后台自动初始化双知识图谱"的项目 id，
// 避免 checkCodeGraphInit 在自动初始化进行期间再次弹窗打扰用户。
const autoInitializingCodegraphProjects = new Set<string>();
const worktreeDialogOpen = ref(false);
const worktreeSourceProjectId = ref("");
const worktreeProjectName = ref("");
const worktreeProjectsRoot = ref("");
const worktreeCreateError = ref("");
const worktreeCreating = ref(false);
const showProjectSkills = ref(false);
const showPluginMarket = ref(false);
const showProjectPresetTasks = ref(false);
const showArchivedSessions = ref(false);
const archivedSessions = ref<AgentArchivedSessionMeta[]>([]);
const archivedSessionDetail = ref<AgentArchivedSessionDetail | null>(null);
const archivedSessionDetailCache = new Map<
  string,
  AgentArchivedSessionDetail
>();
const ARCHIVED_SESSION_DETAIL_CACHE_LIMIT = 12;
let archivedSessionPreviewVersion = 0;
const archivedSessionGroupsOpen = ref<Record<string, boolean>>({});
const archivedSessionsLoading = ref(false);
const archivedSessionDetailLoading = ref(false);
const archivedSessionRestoreState = ref<{
  id: string;
  phase: "restoring" | "completed";
  title: string;
  nextTitle?: string;
} | null>(null);
const archivedSessionsError = ref("");
const archivedRestoreIsActive = computed(() =>
  Boolean(archivedSessionRestoreState.value),
);
const archivedRestoreIsRestoring = computed(
  () => archivedSessionRestoreState.value?.phase === "restoring",
);
const archivedRestoreIsCompleted = computed(
  () => archivedSessionRestoreState.value?.phase === "completed",
);
const archivedRestoreMatchesSelected = computed(() =>
  Boolean(
    archivedSessionRestoreState.value &&
    archivedSessionDetail.value &&
    archivedSessionRestoreState.value.id ===
      archivedSessionDetail.value.meta.id,
  ),
);
const archivedRestoreTitle = computed(
  () => archivedSessionRestoreState.value?.title ?? "",
);
const archivedRestoreNextTitle = computed(
  () => archivedSessionRestoreState.value?.nextTitle ?? "",
);
const pendingDeleteArchivedSession = ref<AgentArchivedSessionMeta | null>(null);
/** 归档会话搜索关键字：非空时走 IPC 关键字搜索（标题/描述/消息正文）。 */
const archivedSessionSearchKeyword = ref("");
/** 已生效（防抖后）的搜索关键字，与输入框分开，避免每次按键都请求。 */
const archivedSessionSearchActive = ref("");
let archivedSessionSearchTimer: ReturnType<typeof setTimeout> | null = null;
const projectPresetTasksDirectRunMode = ref(false);
const projectPresetTasksEditTaskId = ref<string | null>(null);
const runningProjectPresetTaskId = ref<string | null>(null);
const projectSidePanelOpen = ref(false);
const projectSidePanelResizing = ref(false);
const parallelPanelOpen = ref(false);
const parallelPanelOpening = ref(false);
const gitControlPanelOpen = ref(false);
const parallelPanelRestoreBranch = ref("");
const parallelActiveTab = ref<"requirements" | "subChat">("requirements");
const parallelRequirementGroups = ref<ParallelRequirementGroup[]>([]);
const parallelRequirementsLoading = ref(false);
const parallelRequirementsSaving = ref(false);
const parallelRequirementsError = ref("");
const parallelGroupDraft = ref("");
const parallelGroupModalOpen = ref(false);
const parallelGroupModalName = ref("");
const parallelGroupModalBaselineBranch = ref("");
const parallelLocalGitBranches = ref<string[]>([]);
const parallelLocalGitBranchesLoading = ref(false);
const parallelGroupModalError = ref("");
const parallelRequirementModalOpen = ref(false);
const parallelRequirementModalGroupId = ref("");
const parallelRequirementModalEditingId = ref("");
const parallelRequirementModalName = ref("");
const parallelRequirementModalTargetBranch = ref("");
const parallelRequirementModalGeneratingBranch = ref(false);
const parallelRequirementModalError = ref("");
const parallelRequirementSearch = ref("");
const parallelItemDrafts = ref<Record<string, string>>({});
const selectedParallelRequirementId = ref("");
const parallelRequirementContentDraft = ref("");
const parallelRequirementAttachmentsDraft = ref<PendingAttachment[]>([]);
const parallelRequirementFileInputRef = ref<HTMLInputElement | null>(null);
const editingParallelRequirementId = ref("");
const activeWebviewControlRequestId = ref("");
const activeWebviewControlTabId = ref("");
const activeWebviewControlQueueCount = ref(0);
const activeTerminalControlRequestId = ref("");
const activeTerminalControlTabId = ref("");
const activeTerminalControlQueueCount = ref(0);
const editingParallelRequirementTitle = ref("");
const completingParallelRequirementId = ref("");
const pendingCompleteParallelRequirementId = ref("");
const pendingCompleteParallelRequirementTitle = ref("");
const pendingCompleteParallelRequirementBranch = ref("");
const pendingDeleteParallelRequirementId = ref("");
const pendingDeleteParallelRequirementTitle = ref("");
const pendingDeleteParallelRequirementBranch = ref("");
const deletingParallelRequirementId = ref("");
const runningParallelRequirementQueueGroupId = ref("");
const runningParallelRequirementQueueItemId = ref("");
type ProjectSideTabType =
  | "terminal"
  | "side_chat"
  | "browser"
  | "file_viewer"
  | "code_editor";
interface ProjectSideTab {
  id: string;
  type: ProjectSideTabType;
  title: string;
  sessionId?: string;
  url?: string;
  urlDraft?: string;
  webviewSrc?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  webviewReady?: boolean;
  browserAspectRatio?: string;
  fileViewerAttachment?: MessageAttachment;
  fileViewerPath?: string;
}
interface SideChatDraft {
  input: string;
  pendingAttachments: PendingAttachment[];
  editingMessageId: string | null;
  /** 进入编辑态时由原提问回填的附件 id，仅用于「放弃编辑」时回滚这批附件 */
  editingAttachmentIds: string[];
  pending: boolean;
  /**
   * 本轮的计时起点（毫秒时间戳）。
   *
   * 放在 draft 上而不是计时器组件内部：子会话面板用 `v-show`/`v-if` 保留 DOM，
   * 切换标签、切换父会话都会重建组件实例，起点若是组件局部状态就会归零，
   * 而任务其实还在跑。存在 draft 上（与 `pending` 同源）就能跨实例存活。
   */
  pendingStartedAt: number;
  /**
   * 本轮已经投递过补充提示词（状态条按钮的结论态）。
   *
   * 与 `pendingStartedAt` 同理挂在 draft 上：面板重建（切标签 / 切父会话）后
   * 按钮要还记得「你这句已经交上去了」，不能退回未点过的样子。
   */
  pendingSupplemented: boolean;
  /** 本轮已请求立即结束（模型正在收尾）。 */
  pendingFinishing: boolean;
  session: AgentChildSession | null;
  creatingSessionPromise: Promise<AgentChildSession> | null;
  error: string;
  composerHeight: number;
  turnFileChanges: FileChangeRecord[];
  currentRoundTokenUsage?: TokenUsage;
}
interface SideCliDraft {
  input: string;
  pendingAttachments: PendingAttachment[];
  composerHeight: number;
}
type ChatTextSelectionSource = "main" | "side";
interface ChatTextSelectionPayload {
  text: string;
  rect: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}
interface ChatTextSelectionPopover {
  visible: boolean;
  text: string;
  source: ChatTextSelectionSource;
  left: number;
  top: number;
  translating: boolean;
  translation: string;
  translationProvider: "baidu" | "ai" | "";
  translationCopied: boolean;
  error: string;
  filePath: string;
  fileLine?: number;
  fileCheckPending: boolean;
  openFileMenuOpen: boolean;
}
interface ProjectSideSessionCache {
  projectId: string;
  rootPath: string;
  tabs: ProjectSideTab[];
  activeTabId: string;
}
interface CachedTerminalPanel {
  sessionId: string;
  rootPath: string;
  tab: ProjectSideTab;
}
interface CachedSideChatPanel {
  sessionId: string;
  rootPath: string;
  tab: ProjectSideTab;
}
interface CachedBrowserPanel {
  sessionId: string;
  tab: ProjectSideTab;
}
interface CachedFileViewerPanel {
  sessionId: string;
  tab: ProjectSideTab;
}
interface CachedCodeEditorPanel {
  sessionId: string;
  tab: ProjectSideTab;
}
interface SearchMatchInfo {
  count: number;
  index: number;
}
type SearchTargetKind = "main" | "side" | "browser" | "terminal" | "none";
type ProjectTerminalPanelExpose = InstanceType<typeof ProjectTerminalPanel> & {
  search?: (query: string, direction?: "next" | "previous") => SearchMatchInfo;
  clearSearch?: () => void;
  terminalSnapshot?: (options?: {
    lines?: number;
    includeHistory?: boolean;
  }) => unknown;
  writeTerminal?: (
    text: string,
    pressEnter?: boolean,
    waitAfterMs?: number,
  ) => Promise<unknown>;
};
/** 主会话 CLI 终端面板的缓存项：一个会话对应一个常驻面板（参考右侧终端标签页的缓存方案）。 */
interface CachedMainCliPanel {
  sessionId: string;
  projectId: string;
  rootPath: string;
}
type CliAgentPanelExpose = InstanceType<typeof CliAgentPanel> & {
  /** 关闭当前终端并清除其缓存记录（回收孤儿 CLI 进程，仅主会话常驻面板使用）。 */
  disposeSessionTerminal?: () => Promise<void> | void;
};
type ElectronWebviewElement = HTMLElement & {
  src?: string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  reloadIgnoringCache?: () => void;
  stop: () => void;
  loadURL: (url: string) => Promise<void>;
  getURL: () => string;
  getTitle: () => string;
  inspectElement?: (x: number, y: number) => void;
  openDevTools?: () => void;
  executeJavaScript?: (code: string) => Promise<unknown>;
  sendInputEvent?: (event: Record<string, unknown>) => void;
  copy?: () => void;
  cut?: () => void;
  paste?: () => void;
  selectAll?: () => void;
  print?: () => void;
};
interface BrowserContextMenuParams {
  x?: number;
  y?: number;
  pageURL?: string;
  frameURL?: string;
  linkURL?: string;
  linkText?: string;
  srcURL?: string;
  selectionText?: string;
  isEditable?: boolean;
  mediaType?: string;
  hasImageContents?: boolean;
  editFlags?: {
    canUndo?: boolean;
    canRedo?: boolean;
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
}
type BrowserContextMenuEvent = Event & {
  params?: BrowserContextMenuParams;
};
type BrowserContextMenuAction =
  | "addDomToMainChat"
  | "openDomInVscode"
  | "openDomInCursor"
  | "back"
  | "forward"
  | "reload"
  | "reloadIgnoringCache"
  | "openLinkNewTab"
  | "copyLink"
  | "openImageNewTab"
  | "copyImageUrl"
  | "searchSelection"
  | "cut"
  | "copy"
  | "paste"
  | "selectAll"
  | "print"
  | "viewSource"
  | "inspect";
interface BrowserContextMenuItem {
  id: BrowserContextMenuAction | "separator";
  label?: string;
  shortcut?: string;
  disabled?: boolean;
}
interface BrowserContextMenuState {
  visible: boolean;
  tabId: string;
  left: number;
  top: number;
  params: BrowserContextMenuParams | null;
}
interface BrowserDomContextAncestor {
  tag: string;
  selector: string;
  text: string;
  outerHTML: string;
  rect: { x: number; y: number; width: number; height: number };
}
interface BrowserDomContextPayload {
  url: string;
  title: string;
  tag: string;
  selector: string;
  text: string;
  outerHTML: string;
  rect: { x: number; y: number; width: number; height: number };
  ancestorPath?: BrowserDomContextAncestor[];
  source?: string;
  componentName?: string;
  sourceFile?: string;
  sourceLine?: number;
  frameworkHints?: string[];
  attributes?: Record<string, string>;
  x?: number;
  y?: number;
  timestamp?: string;
}
interface MainComposerDraft {
  input: string;
  pendingAttachments: PendingAttachment[];
  composerHeight: number;
}
interface SideComposerDraft {
  tabId: string;
  input: string;
  pendingAttachments: PendingAttachment[];
  composerHeight: number;
  editingMessageId: string | null;
}
interface ArchivedSessionGroup {
  id: string;
  title: string;
  parent: AgentArchivedSessionMeta | null;
  children: AgentArchivedSessionMeta[];
  updatedAt: string;
  archivedAt: string;
}
const projectSideTabs = ref<ProjectSideTab[]>([]);
const activeProjectSideTabId = ref("");
const projectSideTabsSessionId = ref<string | null>(null);
const projectSideSessionCaches = ref<Record<string, ProjectSideSessionCache>>(
  {},
);
const sideChatDrafts = ref<Record<string, SideChatDraft>>({});
const sideCliDrafts = ref<Record<string, SideCliDraft>>({});
const sideCliPanelRefs = ref<
  Record<string, InstanceType<typeof CliAgentPanel> | null>
>({});
const sideChatUserScrolledUp = ref<Record<string, boolean>>({});
const sideChatAutoScrolling = new Set<string>();
const sideChatStreams = new Map<string, ReturnType<typeof useProcessStream>>();
const mainSessionStreams = new Map<
  string,
  ReturnType<typeof useProcessStream>
>();
const sessionCache = new Map<string, AgentSession>();
const loadedSessionProjectIds = ref<string[]>([]);
const sessionLoadingProjectIds = ref<string[]>([]);
/** 项目 id → 该项目会话列表请求的串行队列尾（用于避免并发重复请求）。 */
const sessionLoadQueues = new Map<string, Promise<void>>();
const mainComposerDrafts = ref<Record<string, MainComposerDraft>>({});
const gitCommitBranches = ref<string[]>([]);
const gitCommitLocalBranches = ref<string[]>([]);
const gitCommitCurrentBranch = ref("");
const gitBranchActionLoading = ref(false);
const currentProjectGitRepository = ref<boolean | null>(null);
let currentProjectGitRepositoryRequestId = 0;
const showProjectSideTabMenu = ref(false);
/**
 * 侧栏标签拖拽排序状态。
 *
 * 只记录「正在拖的标签」和「当前落点」，顺序本身在 drop 时一次性重排
 * `projectSideTabs`，避免拖动过程中反复改数组导致面板 key 抖动、终端/webview 被重建。
 */
const draggingProjectSideTabId = ref("");
const projectSideTabDropTarget = ref<{ id: string; after: boolean } | null>(
  null,
);
/** 标签右键菜单的状态（position: fixed，坐标取鼠标位置并做视口内收敛）。 */
const projectSideTabContextMenu = ref<{
  visible: boolean;
  tabId: string;
  left: number;
  top: number;
}>({ visible: false, tabId: "", left: 0, top: 0 });
/**
 * 批量删除标签的二次确认（右键「删除右侧 / 其他所有」时写入）。
 * 与单标签确认 `pendingDeleteProjectSideTabId` 分开保存，文案和数量都不同。
 */
const pendingDeleteProjectSideTabs = ref<{
  ids: string[];
  skippedCount: number;
} | null>(null);
const editingProjectSideTabId = ref("");
const editingProjectSideTabTitle = ref("");
const projectSideTabTitleImeComposing = ref(false);
const projectSideTabInputRefs = ref<Record<string, HTMLInputElement | null>>(
  {},
);
const projectSkillsProjectId = ref<string | null>(null);
const projectPresetTasksProjectId = ref<string | null>(null);
const chatTextSelection = ref<ChatTextSelectionPopover>({
  visible: false,
  text: "",
  source: "main",
  left: 0,
  top: 0,
  translating: false,
  translation: "",
  translationProvider: "",
  translationCopied: false,
  error: "",
  filePath: "",
  fileLine: undefined,
  fileCheckPending: false,
  openFileMenuOpen: false,
});
const imageContextMenu = ref({
  visible: false,
  src: "",
  left: 0,
  top: 0,
});
const newProjectName = ref("");
const newProjectRoot = ref("");
const newCloneUrl = ref("");
const newCloneTargetDir = ref("");
/**
 * 用户重新指定的「项目最终文件夹完整路径」（含最后一级项目文件夹名）。
 * 为空表示还没重新指定，克隆落点按 newCloneTargetDir + 仓库名推导。
 */
const newCloneTargetPath = ref("");
/**
 * 克隆目标已存在且非空。
 * 置为 true 时弹窗会在错误提示下方追加一个输入框，
 * 让用户重新指定项目最终的项目文件夹（含最后一级文件夹名），
 * 并把它的上一级同步回上方「克隆目标路径」与「将克隆到」预览。
 */
const cloneTargetConflict = ref(false);
/** 「添加项目」弹窗当前来源：本地文件夹 / 从 URL 克隆 */
const addProjectTab = ref<"local" | "clone">("local");
const addProjectBusy = ref(false);
const addProjectError = ref("");
/** 设置弹窗的 tab 标识（与 AgentSettingsModal 内部的 SettingsSection 保持一致） */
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

const settingsSection = ref<SettingsSection>("models");

const workProcessExpanded = ref<Record<string, boolean>>({});
const config = ref<AgentConfig>({
  models: [],
  activeModelId: "",
});
const settingsDraft = ref<AgentConfig>({
  models: [],
  activeModelId: "",
});
// Slash 命令数据：全局 + 项目启用的 Skill / MCP 服务。
const slashGlobalSkills = ref<SkillMeta[]>([]);
const slashProjectSkills = ref<SkillMeta[]>([]);
const slashGlobalMcpServers = ref<McpServerSummary[]>([]);
const slashProjectMcpServers = ref<McpServerSummary[]>([]);
const editingModelId = ref("");
const pendingDeleteSessionId = ref<string | null>(null);
const pendingClearSessionHistory = ref(false);
type PendingDeleteMessage = {
  messageId: string;
  role: ChatMessage["role"];
} & (
  | { scope: "main"; sessionId: string }
  | { scope: "child"; sessionId: string; childSessionId: string; tabId: string }
  | {
      scope: "parallel";
      projectId: string;
      requirementId: string;
      tabId: string;
    }
);
const pendingDeleteMessage = ref<PendingDeleteMessage | null>(null);
const pendingDeleteProjectId = ref<string | null>(null);
const pendingDeleteProjectSideTabId = ref<string | null>(null);
const messagesEl = ref<HTMLElement | null>(null);
const mainMessagesSearchRootEl = ref<HTMLElement | null>(null);
const sideMessagesSearchRootEls = ref<Record<string, HTMLElement | null>>({});
const globalSearchInputEl = ref<HTMLInputElement | null>(null);
const terminalPanelRefs = ref<
  Record<string, ProjectTerminalPanelExpose | null>
>({});
const messageAnchorsNavRef = ref<InstanceType<typeof MessageAnchorsNav> | null>(
  null,
);
const sideChatMessagesEl = ref<HTMLElement | null>(null);
const sideChatPanelEl = ref<HTMLElement | null>(null);
const sideChatMessageEls = ref<Record<string, HTMLElement | null>>({});
const sideChatPanelEls = ref<Record<string, HTMLElement | null>>({});
const browserWebviewEls = ref<Record<string, ElectronWebviewElement | null>>(
  {},
);
const browserConsoleLogs = ref<Record<string, BrowserConsoleLogEntry[]>>({});
const browserContextMenu = ref<BrowserContextMenuState>({
  visible: false,
  tabId: "",
  left: 0,
  top: 0,
  params: null,
});
const browserAspectMenuOpenTabId = ref("");
const browserMoreMenuOpenTabId = ref("");
const browserDomOpeningEditor = ref<"vscode" | "cursor" | "">("");
const parallelSideChatMessagesEl = ref<HTMLElement | null>(null);
const parallelSideChatPanelEl = ref<HTMLElement | null>(null);
const composerRef = ref<InstanceType<typeof ChatComposer> | null>(null);
const chatContextBarRef = ref<InstanceType<typeof ChatContextBar> | null>(null);
/** 左侧项目树：定时任务在后台新建会话后，用它把对应项目展开以露出新会话。 */
const projectSidebarRef = ref<InstanceType<typeof ProjectSidebar> | null>(null);
/** 主会话 CLI 常驻面板的 ref 表：会话 ID → 面板实例（一个会话一个终端，切换只切可见性）。 */
const mainCliPanelRefs = ref<Record<string, CliAgentPanelExpose | null>>({});
const cliInput = ref("");
const cliPendingAttachments = ref<PendingAttachment[]>([]);
const pendingAttachments = ref<PendingAttachment[]>([]);
const editingMainMessageId = ref<string | null>(null);
/**
 * 进入编辑态时由原提问回填进输入框的附件 id。
 *
 * 只用于「放弃编辑」时的回滚：这些附件属于那条不再修改的提问，
 * 退出编辑态时应当撤掉；用户在这之后自己新加的附件必须保留。
 */
const editingMainAttachmentIds = ref<string[]>([]);
const imeComposing = ref(false);
const userScrolledUp = ref(false);
/**
 * 主会话消息窗口起点（在 currentSession.messages 中的下标）。
 * 切换会话时只把最近 MAIN_MESSAGE_INITIAL_WINDOW 条挂到 DOM，
 * 向上滚动时每次再往前展开 MAIN_MESSAGE_LOAD_BATCH 条，避免 DOM 过多卡顿。
 * 注意：窗口只影响渲染，currentSession.messages 始终是完整会话，模型入参不变。
 */
const visibleMessageStart = ref(0);
const loadingEarlierMessages = ref(false);
/**
 * 只有在加载确实变慢时才提示「正在加载更早的消息」，避免提示一闪而过
 * 并在消失时带来一次约 20px 的视口跳动。
 */
const showEarlierLoadingHint = ref(false);
let earlierLoadingHintTimer: ReturnType<typeof setTimeout> | undefined;
watch(loadingEarlierMessages, (loading) => {
  clearTimeout(earlierLoadingHintTimer);
  if (!loading) {
    showEarlierLoadingHint.value = false;
    return;
  }
  earlierLoadingHintTimer = setTimeout(() => {
    if (loadingEarlierMessages.value) showEarlierLoadingHint.value = true;
  }, 150);
});
/** 上一次主会话滚动位置：-1 表示刚切换会话、尚未记录，用于识别「用户主动向上滚动」。 */
let lastMainScrollTop = -1;
/** 锚点定位导致的程序化平滑滚动期间，不触发「加载更早消息」。 */
let mainAnchorScrollUntil = 0;
/**
 * 程序化滚动停止后，再过这么久才恢复「加载更早消息」。
 * 平滑滚动是异步动画，固定时长会在动画尾巴处误判成用户向上滚动。
 */
const MAIN_ANCHOR_SCROLL_IDLE_MS = 120;
const turnFileChanges = ref<FileChangeRecord[]>([]);
const trustDepth = ref<AgentTrustDepth>("full");
const pendingApprovalQueue = ref<AgentApprovalRequestPayload[]>([]);
/** 当前展示的审批请求：始终取队首，避免并发请求互相覆盖。 */
const pendingApproval = computed<AgentApprovalRequestPayload | null>(
  () => pendingApprovalQueue.value[0] ?? null,
);
const pendingApprovalCount = computed(() => pendingApprovalQueue.value.length);
const emptyShow = ref(true);
const translateModalOpen = ref(false);
const markdownParseModalOpen = ref(false);
const technicalDocModalOpen = ref(false);
/**
 * 子会话沉淀时的弹窗目标覆盖：为空表示沉淀当前主会话。
 * 只在「子会话」入口写入，关弹窗时清空，避免下次从主会话入口进来仍指向旧的子会话。
 */
const technicalDocTarget = ref<{ sessionId: string; title: string } | null>(null);
const codeReviewModalOpen = ref(false);
const codeReviewModalRef = ref<InstanceType<typeof CodeReviewModal> | null>(
  null,
);
const codeReviewResultPreviewAttachment = ref<MessageAttachment | null>(null);
/** 阶段二「AI 审查」是否正在执行（含终止中）。 */
const codeReviewExecuting = ref(false);
/** 审查执行中尝试切换项目时，待用户确认的项目切换动作。 */
const pendingProjectSwitch = ref<null | (() => void)>(null);
const translateInput = ref("");
const translateResult = ref("");
const translateLoading = ref(false);
const aiTranslateError = ref("");
const translateCopied = ref(false);
const shareDialogOpen = ref(false);
const shareDialogUrl = ref("");
const shareDialogCopied = ref(false);
const mainChatPosterSourceEl = ref<HTMLElement | null>(null);
const conversationPosterOpen = ref(false);
const conversationPosterUrl = ref("");
const conversationPosterLoading = ref(false);
const contextLimitConfirmOpen = ref(false);
const contextLimitPendingAction = ref<null | (() => Promise<void>)>(null);
const contextLimitScope = ref<"main" | "side">("main");
const contextLimitComposerDraft = ref<
  (MainComposerDraft & { editingMessageId: string | null }) | null
>(null);
const contextLimitSideComposerDraft = ref<SideComposerDraft | null>(null);
const CONTEXT_LIMIT_WARNING_PERCENT = 90;

const SIDEBAR_WIDTH_DEFAULT = 272;
const SIDEBAR_WIDTH_MIN = 210;
const SIDEBAR_WIDTH_MAX = 350;
const SIDEBAR_CHAT_MIN = 520;
const SIDEBAR_WIDTH_STORAGE_KEY = "8-forge-ai-agent-sidebar-width";
const COMPOSER_HEIGHT_DEFAULT = 210;
const COMPOSER_HEIGHT_MIN = 136;
/*
  子会话（含 CLI 子会话）输入区的默认高度。
  与主会话的 `COMPOSER_HEIGHT_MIN`（136）分开：子会话面板没有主会话那圈
  居中留白，且上方还压着「常用提示词 / 分支」一行，沿用主会话的最小值会
  显得局促（展开侧栏时几乎只剩一行输入区），这里单独给一个略高的默认值。
  只影响「新建标签的初始高度」与「展开侧栏时重置到的高度」；
  用户拖动调节的下限仍是 `COMPOSER_HEIGHT_MIN`，不强行撑高。
*/
const SIDE_COMPOSER_HEIGHT_DEFAULT = 210;
const COMPOSER_HEIGHT_WITH_ATTACHMENTS_MIN = 200;
const COMPOSER_HEIGHT_MAX = 420;
const COMPOSER_MESSAGES_MIN = 220;
const COMPOSER_HEIGHT_STORAGE_KEY = "8-forge-ai-agent-composer-height";
const PROJECT_SIDE_PANEL_WIDTH_DEFAULT = 312;
const PROJECT_SIDE_PANEL_WIDTH_MIN = 390;
const PROJECT_SIDE_PANEL_WIDTH_MAX_OFFSET = 810;
const windowWidth = ref(
  typeof window === "undefined" ? 1200 : window.innerWidth,
);
const PROJECT_SIDE_PANEL_WIDTH_MAX = computed(
  () => windowWidth.value - PROJECT_SIDE_PANEL_WIDTH_MAX_OFFSET,
);
const PROJECT_SIDE_PANEL_CHAT_MIN = 420;
const PROJECT_SIDE_PANEL_WIDTH_STORAGE_KEY =
  "8-forge-ai-agent-project-side-panel-width";
const SESSION_ATTACHMENT_VIEWER_TITLE = "会话附件解析";

const layoutEl = ref<HTMLElement | null>(null);
const chatMainEl = ref<HTMLElement | null>(null);
const canScrollToTop = ref(false);
const canScrollToBottom = ref(false);
const SCROLL_BUTTON_THRESHOLD = 200;

// ---------------------------------------------------------------------------
// 会话区背景音乐（全局单例的「遥控器」）
// ---------------------------------------------------------------------------
/*
  播放器与播放状态已提升为全局单例（src/composables/useBackgroundMusic.ts）：
  顶部 tab（Agent / 工作流 / Git-tree / 环境-软件 / 文档-写作）是 v-if 切换、
  模块组件会被真实卸载，因此承载音频的 <audio> 必须挂在应用根部（App.vue），
  才不会被切 tab 连带销毁、打断正在播放的背景音乐。
  这里只取按钮需要的方法与状态。
*/
const {
  musicPlaying,
  musicLoading,
  handleMusicButtonClick,
} = useBackgroundMusic();

const sidebarWidth = ref(SIDEBAR_WIDTH_DEFAULT);
const composerHeight = ref(COMPOSER_HEIGHT_DEFAULT);
const mainComposerDefaultHeight = ref(COMPOSER_HEIGHT_DEFAULT);
const projectSidePanelWidth = ref(PROJECT_SIDE_PANEL_WIDTH_DEFAULT);
let stopSidebarResize: (() => void) | null = null;
let stopComposerResize: (() => void) | null = null;
let stopProjectSidePanelResize: (() => void) | null = null;
let restoringMainComposerDraft = false;
let sessionSelectionVersion = 0;
const isElectronRuntime =
  /Electron/i.test(navigator.userAgent) && isIpcAvailable();

const messageAnchorsEl = computed(
  () => messageAnchorsNavRef.value?.messageAnchorsEl ?? null,
);

const { open: openImagePreview } = useImagePreview();
const toast = useToast();
const {
  tooltip: projectSideButtonTooltip,
  show: showProjectSideButtonTooltip,
  hide: hideProjectSideButtonTooltip,
} = useFloatingTooltip();
const currentMainSessionStream = computed(() =>
  currentSession.value ? mainSessionStream(currentSession.value.id) : null,
);
const displayBlocks = computed(
  () => currentMainSessionStream.value?.displayBlocks.value ?? [],
);
const liveContent = computed(
  () => currentMainSessionStream.value?.liveContent.value ?? "",
);
/** 过程块「就地修改」版本号（如工具输出回填），用于在不使用 deep watch 时仍能触发刷新。 */
const processBlocksRevision = computed(
  () => currentMainSessionStream.value?.revision.value ?? 0,
);
const pendingModelRound = computed(
  () => currentMainSessionStream.value?.modelRound.value ?? 0,
);
const pendingModelRoundMax = computed(
  () => currentMainSessionStream.value?.modelRoundMax.value ?? 0,
);
let unsubscribeRuntime: (() => void) | undefined;
let unsubscribeApproval: (() => void) | undefined;
let unsubscribeScheduledTaskRefresh: (() => void) | undefined;
let unsubscribeBrowserOpenNewTab: (() => void) | undefined;
let unsubscribeWebviewControlRequest: (() => void) | undefined;
let unsubscribeTerminalControlRequest: (() => void) | undefined;
let unsubscribeSidebarControlRequest: (() => void) | undefined;
const ERROR_AUTO_CLOSE_MS = 10_000;
let mainErrorAutoCloseTimer: number | null = null;
const sideErrorAutoCloseTimers = new Map<
  string,
  { message: string; timer: number }
>();
const globalSearchOpen = ref(false);
const globalSearchTarget = ref<SearchTargetKind>("main");
const preferredGlobalSearchTarget = ref<SearchTargetKind>("main");
const globalSearchQuery = ref("");
const globalSearchResult = ref<SearchMatchInfo>({ count: 0, index: -1 });
let domSearchMatchElements: HTMLElement[] = [];
let domSearchOriginalRoot: HTMLElement | null = null;
let domSearchLastTarget: HTMLElement | null = null;
let browserSearchLastQuery = "";
let browserSearchLastTabId = "";
let browserSearchLastIndex = -1;

const activeModel = computed(() => {
  const sessionModelId = currentSession.value?.modelId;
  if (sessionModelId) {
    return (
      config.value.models.find((model) => model.id === sessionModelId) ??
      getActiveModel(config.value)
    );
  }
  console.log("getActiveModel(config.value)", getActiveModel(config.value));
  return getActiveModel(config.value);
});
const coreAgent = computed<CoreAgentMode>(() =>
  resolveProjectCoreAgent(contextProject.value, config.value),
);
const isCliAgentMode = computed(() => coreAgent.value !== "8-forge-ai");
const currentTokenUsage = computed<TokenUsage>(() => {
  return totalMessagesTokenUsage(currentSession.value?.messages ?? []);
});
const currentTokenUsageTotal = computed<TokenUsage>(() => {
  return totalMessagesTokenUsageTotal(currentSession.value?.messages ?? []);
});
const currentContentLength = computed(() => {
  return totalMessagesContentLength(currentSession.value?.messages ?? []);
});
const currentContextUsagePercent = computed(() => {
  const contextLength =
    activeModel.value?.contextLength && activeModel.value.contextLength > 0
      ? activeModel.value.contextLength
      : DEFAULT_MODEL_CONTEXT_LENGTH;
  const total = currentTokenUsage.value.inputTokens ?? 0;
  if (!contextLength) return 0;

  return Math.min(100, Math.round((total / contextLength) * 100));
});
function hasMessageTokenUsage(message?: ChatMessage) {
  return (
    typeof message?.tokenUsage?.inputTokens === "number" ||
    typeof message?.tokenUsage?.outputTokens === "number"
  );
}
function lastMessageTokenUsage(
  messages: ChatMessage[],
): TokenUsage | undefined {
  const message = messages[messages.length - 1];
  return hasMessageTokenUsage(message) ? message?.tokenUsage : undefined;
}
function totalMessagesTokenUsage(messages: ChatMessage[]): TokenUsage {
  // return messages.reduce<TokenUsage>((total, message) => ({
  //   inputTokens: (total.inputTokens ?? 0) + (message.tokenUsage?.inputTokens ?? 0),
  //   outputTokens: (total.outputTokens ?? 0) + (message.tokenUsage?.outputTokens ?? 0),
  // }), {});

  const replayMsg = messages?.filter(
    (item) => item.role === "assistant" && item?.tokenUsage,
  );
  return (
    replayMsg[replayMsg.length - 1]?.tokenUsage ?? {
      inputTokens: 0,
      outputTokens: 0,
    }
  );
}
function totalMessagesTokenUsageTotal(messages: ChatMessage[]): TokenUsage {
  return messages.reduce<TokenUsage>(
    (total, message) => ({
      inputTokens:
        (total.inputTokens ?? 0) + (message.tokenUsage?.inputTokens ?? 0),
      outputTokens:
        (total.outputTokens ?? 0) + (message.tokenUsage?.outputTokens ?? 0),
    }),
    {},
  );
}
function totalMessagesContentLength(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += message.content?.length ?? 0;
  }
  return total;
}
function lastUserMessage(messages: ChatMessage[]): ChatMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return messages[i];
  }
  return null;
}
const activeProjectSideTab = computed(() => {
  return (
    projectSideTabs.value.find(
      (tab) => tab.id === activeProjectSideTabId.value,
    ) ??
    projectSideTabs.value[0] ??
    null
  );
});
const activeProjectSideRootPath = computed(() => {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return contextProject.value?.rootPath ?? "";
  return (
    projectSideSessionCaches.value[sessionId]?.rootPath ??
    contextProject.value?.rootPath ??
    ""
  );
});
const cachedProjectSideTerminalPanels = computed<CachedTerminalPanel[]>(() =>
  Object.entries(projectSideSessionCaches.value).flatMap(([sessionId, cache]) =>
    cache.tabs
      .filter((tab) => tab.type === "terminal")
      .map((tab) => ({ sessionId, rootPath: cache.rootPath, tab })),
  ),
);
const cachedProjectSideChatPanels = computed<CachedSideChatPanel[]>(() =>
  Object.entries(projectSideSessionCaches.value).flatMap(([sessionId, cache]) =>
    cache.tabs
      .filter((tab) => tab.type === "side_chat")
      .map((tab) => ({ sessionId, rootPath: cache.rootPath, tab })),
  ),
);
const cachedProjectSideBrowserPanels = computed<CachedBrowserPanel[]>(() =>
  Object.entries(projectSideSessionCaches.value).flatMap(([sessionId, cache]) =>
    cache.tabs
      .filter((tab) => tab.type === "browser")
      .map((tab) => ({ sessionId, tab })),
  ),
);
const cachedProjectSideFileViewerPanels = computed<CachedFileViewerPanel[]>(
  () =>
    Object.entries(projectSideSessionCaches.value).flatMap(
      ([sessionId, cache]) =>
        cache.tabs
          .filter((tab) => tab.type === "file_viewer")
          .map((tab) => ({ sessionId, tab })),
    ),
);
const cachedProjectSideCodeEditorPanels = computed<CachedCodeEditorPanel[]>(
  () =>
    Object.entries(projectSideSessionCaches.value).flatMap(
      ([sessionId, cache]) =>
        cache.tabs
          .filter((tab) => tab.type === "code_editor")
          .map((tab) => ({ sessionId, tab })),
    ),
);
// 需要挂载到 DOM 的子会话面板：可见的，或正在执行任务（pending）的。
// 非可见、且未在执行的任务切走时销毁（v-if），避免隐藏 DOM 累积导致卡顿。
const mountedProjectSideChatPanels = computed<CachedSideChatPanel[]>(() =>
  cachedProjectSideChatPanels.value.filter((panel) =>
    isProjectSideChatPanelMounted(panel),
  ),
);
// ---------------------------------------------------------------------------
// 主会话 CLI 终端：参考右侧终端标签页（ProjectTerminalPanel）的缓存方案。
// 右侧终端按「会话 + 标签」常驻挂载，切换只切换可见性，因此 xterm 实例与 PTY 都不销毁、
// 也不会出现切回时的错行/残影。主会话 CLI 原先只有一个实例，切换会话要靠“快照还原”，
// 这里改为：每个会话一个常驻 CliAgentPanel，仅切换 v-show，避免还原损耗。
// 注意：默认模式（8-forge-ai）不涉及 CLI 面板，渲染分支保持原样。
// ---------------------------------------------------------------------------
/** 已挂载过的会话 ID（用于惰性挂载：只为访问过的会话创建常驻 CLI 面板，避免堆积未使用终端）。 */
const mountedMainCliSessionIds = ref<string[]>([]);
/** 会话 ID → 项目根路径（用于常驻面板的 cwd；面板已挂载后即使切到别的项目也不擅自改 cwd）。 */
const mainCliSessionRootPaths = ref<Record<string, string>>({});
/** 会话 ID → 最近一次被激活的时间（用于超上限时回收最久未用的终端）。 */
const mainCliPanelLastActiveAt = ref<Record<string, number>>({});
/** 会话 ID → 待生效的 cwd 更新（新建会话的面板挂载时，rootPath 可能尚未就绪，稍后补写一次）。 */
const pendingMainCliRootPaths = ref<Record<string, string>>({});
/** 与右侧终端保持一致：最多常驻 4 个 CLI 终端，超出的回收最久未使用者（回收会关闭其 PTY）。 */
const CLI_MAIN_PANEL_CACHE_MAX = 4;
/** 常驻主会话 CLI 面板列表：已挂载过的会话，只要还能定位到 rootPath 就保留。 */
const cachedMainCliPanels = computed<CachedMainCliPanel[]>(() =>
  mountedMainCliSessionIds.value.flatMap((sessionId) => {
    const rootPath = mainCliSessionRootPaths.value[sessionId];
    if (!rootPath) return [];
    const projectId =
      sessionCache.get(sessionId)?.projectId ??
      sessions.value.find((session) => session.id === sessionId)?.projectId ??
      "";
    return [{ sessionId, projectId, rootPath }];
  }),
);
/** 单个主会话 CLI 面板的显示条件（当前会话 + CLI 模式 + 项目已就绪）。 */
function isMainCliPanelActive(panel: CachedMainCliPanel) {
  if (!isCliAgentMode.value) return false;
  if (currentSession.value?.id !== panel.sessionId) return false;
  return Boolean(contextProject.value);
}
/** 记录一个会话的 CLI 面板需要挂载（幂等），并写入其 cwd。 */
function ensureMainCliPanelMounted(sessionId: string, rootPath: string) {
  if (!sessionId) return;
  const normalizedRootPath = rootPath.trim();
  if (!mainCliSessionRootPaths.value[sessionId] && normalizedRootPath) {
    mainCliSessionRootPaths.value = {
      ...mainCliSessionRootPaths.value,
      [sessionId]: normalizedRootPath,
    };
  } else if (!mainCliSessionRootPaths.value[sessionId] && !normalizedRootPath) {
    // rootPath 尚未就绪（例如新建会话刚创建、项目列表还没刷新）：先登记待补写，
    // 避免面板在 cwd 为空时启动终端（后续会以正确的 cwd 重新挂载）。
    pendingMainCliRootPaths.value = {
      ...pendingMainCliRootPaths.value,
      [sessionId]: "",
    };
  }
  if (mountedMainCliSessionIds.value.includes(sessionId)) {
    // 面板已挂载后不再改变 cwd（改 cwd 会重启终端）；仅刷新最近使用时间。
    mainCliPanelLastActiveAt.value = {
      ...mainCliPanelLastActiveAt.value,
      [sessionId]: Date.now(),
    };
    return;
  }
  mountedMainCliSessionIds.value = [
    ...mountedMainCliSessionIds.value,
    sessionId,
  ];
  mainCliPanelLastActiveAt.value = {
    ...mainCliPanelLastActiveAt.value,
    [sessionId]: Date.now(),
  };
  evictOldestMainCliPanels();
}
/** 超额时回收最久未使用的主会话 CLI 面板（与右侧终端缓存上限一致）。 */
function evictOldestMainCliPanels() {
  while (mountedMainCliSessionIds.value.length > CLI_MAIN_PANEL_CACHE_MAX) {
    const activeSessionId = currentSession.value?.id ?? "";
    const candidates = mountedMainCliSessionIds.value.filter(
      (id) => id !== activeSessionId,
    );
    if (!candidates.length) return;
    let oldestId = candidates[0];
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const id of candidates) {
      const at = mainCliPanelLastActiveAt.value[id] ?? 0;
      if (at < oldestAt) {
        oldestAt = at;
        oldestId = id;
      }
    }
    releaseMainCliPanel(oldestId);
  }
}
/** 会话被删除/归档/移出项目时，卸载其常驻 CLI 面板（并回收其终端进程与缓存记录）。 */
function releaseMainCliPanel(sessionId: string) {
  if (!sessionId) return;
  // 面板移除前先让它回收自己的终端进程：删除/归档会话时不能把 CLI 进程留在缓存里。
  // 可见面板可能还没真正启动（deferredStart），此时由该会话自己的 dispose 处理。
  const panel = mainCliPanelRefs.value[sessionId];
  if (panel?.disposeSessionTerminal) {
    void Promise.resolve(panel.disposeSessionTerminal()).catch(() => undefined);
  }
  if (mountedMainCliSessionIds.value.includes(sessionId)) {
    mountedMainCliSessionIds.value = mountedMainCliSessionIds.value.filter(
      (id) => id !== sessionId,
    );
  }
  if (mainCliSessionRootPaths.value[sessionId]) {
    const { [sessionId]: _released, ...rest } = mainCliSessionRootPaths.value;
    mainCliSessionRootPaths.value = rest;
  }
  if (mainCliPanelLastActiveAt.value[sessionId] !== undefined) {
    const { [sessionId]: _releasedAt, ...restActiveAt } =
      mainCliPanelLastActiveAt.value;
    mainCliPanelLastActiveAt.value = restActiveAt;
  }
  if (pendingMainCliRootPaths.value[sessionId] !== undefined) {
    const { [sessionId]: _releasedPending, ...restPending } =
      pendingMainCliRootPaths.value;
    pendingMainCliRootPaths.value = restPending;
  }
  if (mainCliPanelRefs.value[sessionId]) {
    delete mainCliPanelRefs.value[sessionId];
  }
}
const composerMinHeight = computed(() =>
  pendingAttachments.value.length
    ? COMPOSER_HEIGHT_WITH_ATTACHMENTS_MIN
    : COMPOSER_HEIGHT_MIN,
);
const hasConfiguredModel = computed(() =>
  config.value.models.some(
    (model) =>
      model.baseUrl.trim() && model.apiKey.trim() && model.modelId.trim(),
  ),
);
const contextProject = computed(() => {
  const projectId = currentSession.value?.projectId;
  if (!projectId) return null;
  return projects.value.find((p) => p.id === projectId) ?? null;
});
const settingsProject = computed(
  () =>
    contextProject.value ??
    projects.value.find((project) => project.id === activeProjectId.value) ??
    null,
);
const contextSessionTitle = computed(() => {
  if (!currentSession.value) return "";
  return translateSessionTitle(i18n, currentSession.value.title);
});
const contextSessionDescription = computed(() => {
  if (!currentSession.value) return "";
  const meta = sessions.value.find((s) => s.id === currentSession.value?.id);
  return meta?.description ?? currentSession.value.description ?? "";
});
/**
 * 会话进行中的**计时起点**（毫秒时间戳）。
 *
 * 声明成 computed 而不是直接读 ref：模板里 `turnStartedAtBySession[sessionId]`
 * 不会被 Vue 模板编译器收集为依赖（它把 `turnStartedAtBySession[sessionId]`
 * 当作 ref 的属性访问），走 computed 才能保证「当前会话的起点变化」被追踪到。
 *
 * 与下面几个「进行中」派生状态一样，统一从“当前 session”派生：
 * `pendingSessionIds` 是全局账本（侧边栏要点亮所有跑着的会话），
 * 而计时起点只服务当前显示的那一个计时器。
 */
const currentTurnStartedAt = computed(() => {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return 0;
  return turnStartedAtBySession.value[sessionId] ?? 0;
});

const isCurrentSessionPending = computed(() =>
  Boolean(
    currentSession.value?.id &&
    pendingSessionIds.value.includes(currentSession.value.id),
  ),
);
/**
 * 当前会话这一轮是否已经投递过补充提示词 / 已请求立即结束。
 *
 * 与 `currentTurnStartedAt` 同理走 computed：模板里直接写
 * `turnSupplementedBySession[sessionId]` 拿不到依赖收集，切会话后按钮不会再刷新。
 */
const currentTurnSupplemented = computed(() => {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return false;
  return Boolean(turnSupplementedBySession.value[sessionId]);
});
const currentTurnFinishing = computed(() => {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return false;
  return Boolean(turnFinishingBySession.value[sessionId]);
});
const isCurrentConversationBusy = computed(() => {
  // 只要有任一会话（主会话或子会话）正在模型生成中，即视为全局忙碌。
  // 之前仅判断「当前会话」，导致切换到其他 session 后按钮被错误解锁。
  if (pendingSessionIds.value.length > 0) return true;
  return projectSideTabs.value.some(
    (tab) => tab.type === "side_chat" && sideChatDraft(tab.id).pending,
  );
});
const busyDisabledTooltip = computed(() =>
  isCurrentConversationBusy.value ? "模型进行中，此功能不可用" : "",
);

/**
 * 右侧标签「关闭 / 删除」按钮是否禁用。
 * - 子会话（side_chat）：仅该子会话自身进行中时禁用（删除正在执行的子会话会中断任务）；
 * - 终端 / 浏览器 / 文件解析 / 代码编辑器：任何时间都可删除，不受模型是否进行中约束
 *   （这些标签不承载模型任务，删除只是回收对应的 PTY / webview / 面板引用）。
 */
function isProjectSideTabCloseDisabled(tab: ProjectSideTab) {
  if (tab.type !== "side_chat") return false;
  return Boolean(sideChatDraft(tab.id).pending);
}

/** 右侧标签关闭按钮的禁用提示文案（为空表示可用）。 */
function projectSideTabCloseTooltip(tab: ProjectSideTab) {
  return isProjectSideTabCloseDisabled(tab) ? "子会话进行中，此功能不可用" : "";
}

/**
 * 子会话「归档」按钮是否禁用。
 *
 * 与同名 tab 上的「编辑（重命名）」按钮保持同一场景：只受「该子会话自身是否在生成」约束。
 * 主会话或其它子会话正在生成时不应禁用本按钮——归档只操作这一条子会话，
 * 主进程 archiveChildSession 也按 childSessionId 单独建索引，
 * 用全局忙碌态拦截既没有保护作用（点不到真正要保护的对象），又会让用户误以为功能不可用。
 *
 * 中间那段「刷新子会话」按钮同样是只看 sideChatDraft(tab.id).pending，此处与之一致。
 */
function isChildSessionArchiveDisabled(tab: ProjectSideTab) {
  return Boolean(sideChatDraft(tab.id).pending);
}

/** 子会话归档按钮的禁用提示文案（为空表示可用）。 */
function childSessionArchiveTooltip(tab: ProjectSideTab) {
  return isChildSessionArchiveDisabled(tab) ? "子会话进行中，此功能不可用" : "";
}

/**
 * 多需求面板内子会话「归档」按钮是否禁用。
 * 队列运行中整体锁定（归档函数本身也在队列运行时早退）；
 * 其余情况只看该子会话自身——与普通子会话归档保持一致。
 */
function isParallelChildSessionArchiveDisabled(tab: ProjectSideTab | null) {
  if (!tab) return true;
  return (
    isParallelRequirementQueueRunning.value ||
    Boolean(sideChatDraft(tab.id).pending)
  );
}

/** 多需求面板内子会话归档按钮的禁用提示文案（为空表示可用）。 */
function parallelChildSessionArchiveTooltip(tab: ProjectSideTab | null) {
  if (!tab) return "";
  if (isParallelRequirementQueueRunning.value)
    return "多需求隔离串行运行中，此功能不可用";
  return sideChatDraft(tab.id).pending ? "子会话进行中，此功能不可用" : "";
}

/**
 * 发送并发限制已从「项目级」下调为「会话级」。
 *
 * 原实现对同一项目下所有会话做全局串行（禁止主会话运行期间在子会话提问，也禁止多个子会话并行），
 * 但主进程的并发控制本就是按 sessionId 建索引的：
 *   - activeRequests / startingRequests / turnBaselines 均为 Map<string, ...>，主会话与子会话 key 不同；
 *   - 落盘走 saveMainSessionPreservingLatestChildren / saveChildSessionPreservingLatestSession，
 *     两者保存前都会重新 loadSession 并只覆盖自己那一份，天然支持并发回合。
 * 因此项目级串行在前端是过度约束，现放开为：主会话与子会话、以及多个子会话可同时执行。
 *
 * 「同一会话自身不得重复发送」仍被保留，由各自会话的 pending 状态拦截：
 *   - 主会话：canSend 内含 !isCurrentSessionPending，且 pending 时发送按钮已切换为停止按钮；
 *   - 子会话：sendSideChatMessage / sendParallelChatMessage 内部有 draft.pending 早退。
 */
const pendingFileChanges = computed(() =>
  mergeFileChangeItems(
    // 工作区 diff 记录需挂上「工具块 patch」推导的 AI 锚点，否则进行中的 diff 会缺 AI 标记。
    fileChangesFromRecords(
      turnFileChanges.value,
      "live",
      collectAiChangeLinesFromProcessBlocks(displayBlocks.value),
    ),
    fileChangesFromProcessBlocks(displayBlocks.value, "pending"),
  ),
);
const editableMainMessageId = computed(() => {
  if (isCurrentSessionPending.value) return "";
  return lastUserMessage(currentSession.value?.messages ?? [])?.id ?? "";
});
const pendingDeleteProjectName = computed(
  () =>
    projects.value.find((p) => p.id === pendingDeleteProjectId.value)?.name ??
    "",
);
const pendingDeleteSessionTitle = computed(() => {
  const session =
    sessions.value.find((s) => s.id === pendingDeleteSessionId.value) ?? null;
  return session ? translateSessionTitle(i18n, session.title) : "";
});
const pendingDeleteProjectSideTabTitle = computed(() => {
  const tab =
    projectSideTabs.value.find(
      (item) => item.id === pendingDeleteProjectSideTabId.value,
    ) ?? null;
  return tab ? projectSideTabTitle(tab) : "";
});
const pendingDeleteArchivedSessionTitle = computed(() => {
  const meta = pendingDeleteArchivedSession.value;
  return meta ? translateSessionTitle(i18n, meta.title) : "";
});
const chatTextSelectionStyle = computed(() => {
  const viewportWidth =
    typeof window === "undefined" ? 1200 : window.innerWidth;
  const left = Math.min(
    Math.max(chatTextSelection.value.left, 104),
    viewportWidth - 104,
  );
  return {
    left: `${left}px`,
    top: `${Math.max(chatTextSelection.value.top, 12)}px`,
  };
});
const canDeleteProject = computed(() => projects.value.length > 0);
const projectSkillsProject = computed(() => {
  if (!projectSkillsProjectId.value) return null;
  return (
    projects.value.find((p) => p.id === projectSkillsProjectId.value) ?? null
  );
});
const projectPresetTasksProject = computed(() => {
  if (!projectPresetTasksProjectId.value) return null;
  return (
    projects.value.find((p) => p.id === projectPresetTasksProjectId.value) ??
    null
  );
});

const archivedSessionGroups = computed<ArchivedSessionGroup[]>(() => {
  const groups = new Map<string, ArchivedSessionGroup>();
  const orphanPrefix = "__archived_parent__";

  for (const item of archivedSessions.value) {
    if (item.type === "main") {
      const existing = groups.get(item.id);
      groups.set(item.id, {
        id: item.id,
        title: item.title,
        parent: item,
        children: existing?.children ?? [],
        updatedAt: maxIso(item.updatedAt, existing?.updatedAt),
        archivedAt: minIso(item.archivedAt, existing?.archivedAt),
      });
      continue;
    }

    const groupId =
      item.parentSessionId ?? `${orphanPrefix}${item.parentTitle ?? item.id}`;
    const existing = groups.get(groupId);
    groups.set(groupId, {
      id: groupId,
      title: item.parentTitle ?? t("agent.parentSession"),
      parent: existing?.parent ?? null,
      children: [...(existing?.children ?? []), item],
      updatedAt: maxIso(item.updatedAt, existing?.updatedAt),
      archivedAt: minIso(item.archivedAt, existing?.archivedAt),
    });
  }

  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      children: [...group.children].sort((a, b) =>
        b.archivedAt.localeCompare(a.archivedAt),
      ),
    }))
    .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
});

const ARCHIVED_SESSION_GROUP_PAGE_SIZE = 10;
const archivedSessionGroupTotal = ref(0);
const archivedSessionItemTotal = ref(0);
const archivedSessionPage = ref(1);
const archivedSessionPageCount = computed(() =>
  Math.max(
    1,
    Math.ceil(
      archivedSessionGroupTotal.value / ARCHIVED_SESSION_GROUP_PAGE_SIZE,
    ),
  ),
);
const archivedSessionPageNumbers = computed(() => {
  const visibleCount = Math.min(5, archivedSessionPageCount.value);
  const start = Math.min(
    Math.max(1, archivedSessionPage.value - Math.floor(visibleCount / 2)),
    archivedSessionPageCount.value - visibleCount + 1,
  );
  return Array.from({ length: visibleCount }, (_, index) => start + index);
});
async function changeArchivedSessionPage(page: number) {
  const nextPage = Math.min(
    Math.max(1, Math.round(page)),
    archivedSessionPageCount.value,
  );
  if (nextPage === archivedSessionPage.value || archivedSessionsLoading.value)
    return;
  await loadArchivedSessions(activeProjectId.value, nextPage);
}

const selectedParallelRequirement = computed(() => {
  for (const group of parallelRequirementGroups.value) {
    const item = group.items.find(
      (entry) => entry.id === selectedParallelRequirementId.value,
    );
    if (item) return { group, item };
  }
  return null;
});
const selectedParallelChildSessionId = computed(
  () => selectedParallelRequirement.value?.item.parallelChildSession?.id ?? "",
);
function parallelRequirementSideChatTabId(itemId: string) {
  return `parallel-requirement-${itemId}`;
}

const selectedParallelSideChatTab = computed<ProjectSideTab | null>(() => {
  const selected = selectedParallelRequirement.value;
  if (!selected) return null;
  return {
    // 并行需求里的子会话 UI 状态必须稳定绑定到需求 ID。
    // 多需求隔离串行内的子会话 UI 状态必须稳定绑定到需求 ID。
    // 其真实会话内容也单独存储在 parallel-requirements.json 内，不进入侧边栏子会话。
    id: parallelRequirementSideChatTabId(selected.item.id),
    type: "side_chat",
    title: selected.item.title,
    sessionId: selected.item.parallelChildSession?.id,
  };
});
const filteredParallelRequirementGroups = computed(() => {
  const keyword = parallelRequirementSearch.value.trim().toLowerCase();
  if (!keyword) return parallelRequirementGroups.value;
  return parallelRequirementGroups.value
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.title.toLowerCase().includes(keyword) ||
          (item.content ?? "").toLowerCase().includes(keyword),
      ),
    }))
    .filter(
      (group) =>
        group.title.toLowerCase().includes(keyword) || group.items.length > 0,
    );
});
const isParallelRequirementQueueRunning = computed(() =>
  Boolean(runningParallelRequirementQueueGroupId.value),
);
const sidebarPendingSessionIds = computed(() => {
  const ids = new Set(pendingSessionIds.value);
  const currentId = currentSession.value?.id;

  if (
    currentId &&
    projectSideTabs.value.some(
      (tab) =>
        tab.type === "side_chat" && sideChatDrafts.value[tab.id]?.pending,
    )
  ) {
    ids.add(currentId);
  }

  for (const [sessionId, cache] of Object.entries(
    projectSideSessionCaches.value,
  )) {
    if (
      cache.tabs.some(
        (tab) =>
          tab.type === "side_chat" && sideChatDrafts.value[tab.id]?.pending,
      )
    ) {
      ids.add(sessionId);
    }
  }

  const parallelTab = selectedParallelSideChatTab.value;
  if (
    currentId &&
    (isParallelRequirementQueueRunning.value ||
      (parallelTab && sideChatDrafts.value[parallelTab.id]?.pending))
  ) {
    ids.add(currentId);
  }

  return Array.from(ids);
});

/** 解析 session 所属项目：优先取已加载缓存，其次取元数据。 */
function sessionProjectIdOf(sessionId: string): string {
  return (
    sessionCache.get(sessionId)?.projectId ??
    sessions.value.find((session) => session.id === sessionId)?.projectId ??
    ""
  );
}

/**
 * 项目维度忙碌集合：把「进行中的 session」归并到各自所属项目。
 * 只有该项目自身存在进行中的 session 才算忙碌，项目之间完全隔离——
 * 别的项目有模型在跑，不影响本项目的设置 / 删除操作。
 */
const busyProjectIds = computed(() => {
  const ids = new Set<string>();
  for (const sessionId of sidebarPendingSessionIds.value) {
    const projectId = sessionProjectIdOf(sessionId);
    if (projectId) ids.add(projectId);
  }
  return Array.from(ids);
});

function isProjectBusy(projectId: string) {
  return busyProjectIds.value.includes(projectId);
}

function openCodeReviewModal() {
  if (!contextProject.value) return;
  codeReviewModalOpen.value = true;
}

function closeCodeReviewModal() {
  codeReviewModalOpen.value = false;
}

function clearCodeReviewForProjectSwitch() {
  void codeReviewModalRef.value?.cancelAndResetForProjectSwitch();
  codeReviewModalOpen.value = false;
}

/**
 * 统一的项目切换入口。
 * 智能 CR 正在执行时，若目标确实属于另一个项目，则先挂起切换动作并弹出确认框；
 * 用户确认后再终止审查并执行切换。同项目内的会话切换不拦截。
 */
function requestProjectSwitch(action: () => void, targetProjectId?: string) {
  const currentProjectId =
    currentSession.value?.projectId ?? activeProjectId.value ?? "";
  // targetProjectId 未知（undefined）时不拦截；已知且与当前项目不同才确认。
  const changesProject = Boolean(
    codeReviewExecuting.value &&
    targetProjectId &&
    targetProjectId !== currentProjectId,
  );
  if (!changesProject) {
    action();
    return;
  }
  pendingProjectSwitch.value = action;
}

function cancelProjectSwitch() {
  pendingProjectSwitch.value = null;
}

function confirmProjectSwitch() {
  const action = pendingProjectSwitch.value;
  pendingProjectSwitch.value = null;
  // 用户确认切换后再终止当前审查，避免确认框弹出期间审查被提前中断。
  clearCodeReviewForProjectSwitch();
  action?.();
}

/** 左侧会话选择（可能跨项目） */
function requestSessionSwitch(id: string) {
  const meta = sessions.value.find((session) => session.id === id);
  const currentProjectId =
    currentSession.value?.projectId ?? activeProjectId.value ?? "";
  // 找不到元数据时按「可能跨项目」处理，优先保护正在进行中的 CR。
  const targetProjectId =
    meta?.projectId ??
    (currentProjectId ? `${currentProjectId}__unknown__` : "");
  requestProjectSwitch(() => void selectSession(id), targetProjectId);
}

/** 左侧「新建会话」（可能跨项目） */
function requestNewChat(projectId?: string, title?: string) {
  requestProjectSwitch(
    () => void handleNewChat(projectId, title),
    projectId ?? activeProjectId.value,
  );
}

/** 左侧「归档会话」浏览（会切换 activeProjectId） */
function requestOpenArchivedSessions(projectId: string, event?: Event) {
  requestProjectSwitch(
    () => void openArchivedSessions(projectId, event),
    projectId,
  );
}

/** 会话移动到其它项目 */
function requestSessionMoved(
  session: AgentSession,
  sourceProjectId: string,
  targetProjectId: string,
) {
  requestProjectSwitch(
    () => void handleSessionMoved(session, sourceProjectId, targetProjectId),
    targetProjectId,
  );
}

/** 智能 CR 执行状态回流：同步本地状态并向上冒泡。 */
function handleCodeReviewExecutingChanged(executing: boolean) {
  codeReviewExecuting.value = executing;
  emit("code-review-executing-changed", executing);
}

function addCodeReviewToMainChat(payload: {
  attachment: MessageAttachment;
  text: string;
}) {
  const attachment: PendingAttachment = {
    ...payload.attachment,
    previewUrl: undefined,
  };
  if (isCliAgentMode.value) {
    cliPendingAttachments.value = [...cliPendingAttachments.value, attachment];
    cliInput.value = appendCliDraftText(cliInput.value, payload.text);
  } else {
    pendingAttachments.value = [...pendingAttachments.value, attachment];
    input.value = appendDraftText(input.value, payload.text);
    cacheCurrentMainComposerDraft();
  }
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

function openCodeReviewResultPreview(attachment: MessageAttachment) {
  if (attachment.kind !== "code-review") return;
  codeReviewResultPreviewAttachment.value = attachment;
}

function closeCodeReviewResultPreview() {
  codeReviewResultPreviewAttachment.value = null;
}

function normalizeParallelRequirementGroups(
  groups: ParallelRequirementGroup[],
) {
  let changed = false;
  const normalizedGroups = groups.map((group) => ({
    ...group,
    items: group.items.map((item) => {
      if (item.status) return item;
      changed = true;
      return { ...item, status: "pending" as const };
    }),
  }));
  return { groups: normalizedGroups, changed };
}

function isParallelRequirementCompleted(
  item: ParallelRequirementGroup["items"][number],
) {
  return item.status === "completed";
}

async function ensureCurrentGitBranchCleanForParallelAction(
  actionLabel: string,
) {
  const project = contextProject.value;
  if (!project) {
    toast.show(t("agent.addProjectFirst"), "info");
    return false;
  }

  try {
    // 这里只用当前分支名做「是否干净」判断，无需基线推断。
    const branchResult = await bridge.agent.listGitBranchesQuick(project.id);
    const currentBranch = branchResult.current.trim();
    if (!currentBranch) {
      toast.show(
        `当前 Git 分支未知，请确认项目 Git 状态后再${actionLabel}。`,
        "info",
      );
      return false;
    }

    const cleanResult = await bridge.agent.checkGitBranchClean(
      project.id,
      currentBranch,
    );
    if (!cleanResult.clean) {
      toast.show(
        `当前「${currentBranch}」分支存在未提交改动，请先提交当前改动后再${actionLabel}。`,
        "info",
      );
      return false;
    }

    return true;
  } catch (e) {
    toast.show(formatError(e), "error");
    return false;
  }
}

function parallelRequirementRunnableItems(group: ParallelRequirementGroup) {
  return group.items.filter(
    (item) =>
      !isParallelRequirementCompleted(item) &&
      ((item.content ?? "").trim() || (item.attachments ?? []).length),
  );
}

function findParallelRequirementGroup(groupId: string) {
  return (
    parallelRequirementGroups.value.find((group) => group.id === groupId) ??
    null
  );
}

const userMessageAnchors = computed(() => {
  const messages = currentSession.value?.messages ?? [];
  let index = 0;
  return messages
    .filter((message) => message.role === "user")
    .map((message) => ({
      id: message.id,
      index: ++index,
      preview: buildUserMessageAnchorPreview(message, {
        attachments: (names) => t("agent.messageAnchorAttachments", { names }),
        empty: t("agent.messageAnchorEmpty"),
      }),
    }));
});

const showMessageAnchors = computed(() => userMessageAnchors.value.length >= 2);

const {
  activeUserAnchorId,
  scrollToUserMessage,
  handleMessagesScroll: updateMainMessagesScrollState,
  scrollToBottom,
} = useChatScroll({
  messagesEl,
  messageAnchorsEl,
  currentSessionId: computed(() => currentSession.value?.id),
  messageCount: computed(() => currentSession.value?.messages.length ?? 0),
  userMessageAnchors,
  userScrolledUp,
  onSessionSwitch: () => messageAnchorsNavRef.value?.hideAnchorTooltip(),
});

/** 切换会话时先挂载最近 5 条；向上滚动时每次再向前展开 10 条。 */
const MAIN_MESSAGE_INITIAL_WINDOW = 5;
const MAIN_MESSAGE_LOAD_BATCH = 10;
/** 距离顶部多少像素时触发「加载更早消息」。 */
const MAIN_MESSAGE_LOAD_THRESHOLD = 80;

const mainSessionMessages = computed(
  () => currentSession.value?.messages ?? [],
);

/**
 * 当前实际挂载到 DOM 的窗口起点（会话 messages 数组下标）。
 * 会话数据本身始终完整，窗口只决定渲染范围，模型入参不受影响。
 */
const mainMessageWindowStart = computed(() => {
  const total = mainSessionMessages.value.length;
  if (total <= 0) return 0;
  // 至少保留底部一整屏初始窗口，避免会话被截断（如编辑重试后 messages 变短）时只剩最后一条。
  const maxStart = Math.max(0, total - MAIN_MESSAGE_INITIAL_WINDOW);
  return Math.max(0, Math.min(visibleMessageStart.value, maxStart));
});

const visibleMainMessages = computed(() => {
  const messages = mainSessionMessages.value;
  const start = mainMessageWindowStart.value;
  return start <= 0 ? messages : messages.slice(start);
});

function resetMainMessageWindow() {
  const total = mainSessionMessages.value.length;
  visibleMessageStart.value = Math.max(0, total - MAIN_MESSAGE_INITIAL_WINDOW);
  loadingEarlierMessages.value = false;
  lastMainScrollTop = -1;
}

/** 向上展开一批更早消息，并保持视口位置不跳动。 */
async function loadEarlierMainMessages() {
  if (loadingEarlierMessages.value) return;
  const start = mainMessageWindowStart.value;
  if (start <= 0) return;

  loadingEarlierMessages.value = true;
  const el = messagesEl.value;
  const previousHeight = el?.scrollHeight ?? 0;
  const previousTop = el?.scrollTop ?? 0;
  try {
    visibleMessageStart.value = Math.max(0, start - MAIN_MESSAGE_LOAD_BATCH);
    await nextTick();
    if (el) {
      el.scrollTop =
        previousTop + Math.max(0, el.scrollHeight - previousHeight);
    }
  } finally {
    loadingEarlierMessages.value = false;
  }
}

function maybeLoadEarlierMainMessages() {
  if (loadingEarlierMessages.value) return;
  const el = messagesEl.value;
  if (!el) return;
  // 锚点定位等程序化滚动期间不加载更早消息；但位置要照常记录，
  // 否则抑制期结束后第一个滚动事件会拿「跳转前的旧位置」比较，
  // 把程序化滚动误判成用户向上滚，白白多展开一批消息。
  if (Date.now() < mainAnchorScrollUntil) {
    lastMainScrollTop = el.scrollTop;
    mainAnchorScrollUntil = Date.now() + MAIN_ANCHOR_SCROLL_IDLE_MS;
    return;
  }
  if (mainMessageWindowStart.value <= 0) return;
  // 首次事件只用于记录位置（切换会话后的自动滚动不应该触发加载）。
  const previousTop = lastMainScrollTop;
  lastMainScrollTop = el.scrollTop;
  if (previousTop < 0) return;
  // 只认「用户滚动到顶部附近并继续向上」。
  if (el.scrollTop > MAIN_MESSAGE_LOAD_THRESHOLD) return;
  if (el.scrollTop >= previousTop) return;
  void loadEarlierMainMessages();
}

/** 一次展开到会话最开头（「回到顶部」按钮用），分批让出主线程避免长时间卡死。 */
async function expandMainMessagesToStart() {
  if (loadingEarlierMessages.value) return;
  loadingEarlierMessages.value = true;
  try {
    let batch = 0;
    while (mainMessageWindowStart.value > 0) {
      visibleMessageStart.value = Math.max(
        0,
        mainMessageWindowStart.value - MAIN_MESSAGE_LOAD_BATCH,
      );
      await nextTick();
      // 每若干批让出一帧，超长会话也能看到渐进展开的过程而不是整屏卡死。
      batch += 1;
      if (batch % 5 === 0) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
    }
  } finally {
    loadingEarlierMessages.value = false;
  }
}

/**
 * 会话内容不足一屏时容器无法滚动，用户没有「向上滚动」的机会。
 * 此时继续向前展开，直到容器可滚动或已到会话开头，并保持视口贴底。
 */
async function ensureMainMessagesScrollable() {
  if (loadingEarlierMessages.value) return;
  let expanded = false;
  while (mainMessageWindowStart.value > 0) {
    await nextTick();
    const el = messagesEl.value;
    if (!el) return;
    if (el.scrollHeight > el.clientHeight + MAIN_MESSAGE_LOAD_THRESHOLD) break;
    visibleMessageStart.value = Math.max(
      0,
      mainMessageWindowStart.value - MAIN_MESSAGE_LOAD_BATCH,
    );
    expanded = true;
  }
  if (!expanded) return;
  await nextTick();
  const el = messagesEl.value;
  if (el && !userScrolledUp.value) el.scrollTop = el.scrollHeight;
}

watch(
  () => currentSession.value?.id,
  () => {
    resetMainMessageWindow();
    void ensureMainMessagesScrollable();
  },
);

/**
 * 锚点定位：只做「必要的最小补齐」，能不动 DOM 就不动。
 *
 * - 目标位置（及其下方到最底部）已经在 DOM 里 —— 直接滚动，不重新渲染。
 * - 目标位置在窗口上方 —— 只把窗口起点前移到目标位置，缺口部分自动补上，
 *   已渲染的底部消息保持同一个 key，Vue 会复用节点，不会重建。
 */
async function handleUserAnchorSelect(messageId: string) {
  mainAnchorScrollUntil = Date.now() + 700;
  lastMainScrollTop = messagesEl.value?.scrollTop ?? -1;

  const targetInDom = Boolean(
    document.getElementById(userMessageAnchorId(messageId)),
  );
  if (targetInDom) {
    scrollToUserMessage(messageId);
    return;
  }

  const index = mainSessionMessages.value.findIndex(
    (message) => message.id === messageId,
  );
  if (index >= 0 && index < mainMessageWindowStart.value) {
    visibleMessageStart.value = index;
    await nextTick();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  }
  lastMainScrollTop = messagesEl.value?.scrollTop ?? -1;
  scrollToUserMessage(messageId);
}

function formatError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return translateError(i18n, message);
}

function isCodegraphInitReminderDisabled(projectId: string) {
  if (!projectId) return false;
  try {
    const raw = localStorage.getItem(CODEGRAPH_INIT_REMINDER_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.includes(projectId);
  } catch {
    return false;
  }
}

async function checkCodeGraphInit(projectId?: string) {
  await sleep(1500);

  const targetProjectId = projectId ?? activeProjectId.value;
  const project = projects.value.find((item) => item.id === targetProjectId);
  if (!project?.rootPath || !targetProjectId || codegraphInitBusy.value) return;
  if (isCodegraphInitReminderDisabled(targetProjectId)) return;
  // 创建项目后自动初始化双知识图谱正在进行时，不要弹出初始化提醒打扰用户。
  if (autoInitializingCodegraphProjects.has(targetProjectId)) return;

  try {
    const status = await bridge.app.checkProjectCodegraph(project.rootPath);
    if (status.codegraph && status.codeReviewGraph) return;
    codegraphInitProjectId.value = targetProjectId;
    codegraphInitRootPath.value = project.rootPath;
    codegraphInitError.value = "";
    codegraphInitDialogOpen.value = true;
  } catch (error) {
    codegraphInitProjectId.value = targetProjectId;
    codegraphInitRootPath.value = project.rootPath;
    codegraphInitError.value =
      error instanceof Error ? error.message : String(error);
    codegraphInitDialogOpen.value = true;
  }
}

function closeCodegraphInitDialog() {
  // 不在 busy 时拦截关闭：调用方各自保证（取消按钮走 cancelCodegraphInit、
  // Escape 与「不再提醒」有自己的 busy 守卫），初始化成功路径需要在 busy 期间关闭弹窗。
  codegraphInitDialogOpen.value = false;
  codegraphInitError.value = "";
  codegraphInitRootPath.value = "";
  codegraphInitProjectId.value = "";
}

/**
 * 取消按钮：初始化进行中时中止后端双图谱任务并关闭弹窗；空闲时等价于关闭弹窗。
 */
async function cancelCodegraphInit() {
  if (!codegraphInitBusy.value) {
    closeCodegraphInitDialog();
    return;
  }
  codegraphInitCancelRequested.value = true;
  try {
    await bridge.app.cancelProjectCodegraph(codegraphInitRootPath.value);
  } catch {
    // 取消调用失败不阻塞 UI；后端 runCommand 的超时（20 分钟）仍会兜底结束任务。
  }
  codegraphInitBusy.value = false;
  closeCodegraphInitDialog();
  toast.show("已取消知识图谱任务", "info");
}

function disableCodegraphInitReminder() {
  if (codegraphInitBusy.value || !codegraphInitProjectId.value) return;
  try {
    const raw = localStorage.getItem(CODEGRAPH_INIT_REMINDER_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const dismissedProjectIds = Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
    if (!dismissedProjectIds.includes(codegraphInitProjectId.value)) {
      dismissedProjectIds.push(codegraphInitProjectId.value);
    }
    localStorage.setItem(
      CODEGRAPH_INIT_REMINDER_STORAGE_KEY,
      JSON.stringify(dismissedProjectIds),
    );
  } catch {
    // Ignore storage failures; closing the current reminder is still useful.
  }
  closeCodegraphInitDialog();
}

async function initializeCodegraphFromDialog() {
  if (codegraphInitBusy.value || !codegraphInitRootPath.value) return;
  codegraphInitBusy.value = true;
  codegraphInitError.value = "";
  try {
    // 与右上角知识图谱按钮的“初始化”操作保持一致。
    await bridge.app.generateProjectCodegraph(codegraphInitRootPath.value);
    closeCodegraphInitDialog();
    toast.show("项目双知识图谱初始化完成", "success");
  } catch (error) {
    // 用户主动取消时后端抛「已取消」，由取消按钮统一提示，不再报错。
    if (codegraphInitCancelRequested.value) {
      codegraphInitCancelRequested.value = false;
    } else {
      codegraphInitError.value =
        error instanceof Error ? error.message : String(error);
    }
  } finally {
    codegraphInitBusy.value = false;
  }
}

function handleCodegraphInitDialogKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  // 任务进行中按 Escape 等价于点击「取消」：中止任务并关闭弹窗。
  if (codegraphInitBusy.value) {
    void cancelCodegraphInit();
    return;
  }
  closeCodegraphInitDialog();
}

function openCodegraphFromInitDialog() {
  if (codegraphInitBusy.value) return;
  void openCodegraphDialog();
}

function setMainError(message: string) {
  error.value = message;
}

function cloneForIpc<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return String(value) as T;
  }
}

const MAX_WEBVIEW_RESULT_STRING_LENGTH = 8_000;
const MAX_WEBVIEW_RESULT_ARRAY_LENGTH = 120;
const MAX_WEBVIEW_RESULT_OBJECT_KEYS = 100;
const MAX_WEBVIEW_RESULT_DEPTH = 5;

function boundWebviewResult(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return value.length <= MAX_WEBVIEW_RESULT_STRING_LENGTH
      ? value
      : `${value.slice(0, MAX_WEBVIEW_RESULT_STRING_LENGTH)}...(value truncated)`;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_WEBVIEW_RESULT_DEPTH) return "[object truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_WEBVIEW_RESULT_ARRAY_LENGTH)
      .map((item) => boundWebviewResult(item, depth + 1, seen));
    if (value.length > items.length) {
      items.push(`...(array truncated, total=${value.length})`);
    }
    return items;
  }

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(
    0,
    MAX_WEBVIEW_RESULT_OBJECT_KEYS,
  )) {
    result[key] = boundWebviewResult(item, depth + 1, seen);
  }
  const keyCount = Object.keys(value).length;
  if (keyCount > Object.keys(result).length) {
    result.__truncated__ = `...(object truncated, totalKeys=${keyCount})`;
  }
  return result;
}

function webviewControlSendResponse(
  id: string,
  ok: boolean,
  result?: unknown,
  errorMessage?: string,
) {
  if (!isElectronRuntime) return;
  window.ipcRenderer.send("agent:webview-control-response", {
    id,
    ok,
    result: boundWebviewResult(result),
    error: errorMessage,
  });
}

function terminalControlSendResponse(
  id: string,
  ok: boolean,
  result?: unknown,
  errorMessage?: string,
) {
  if (!isElectronRuntime) return;
  window.ipcRenderer.send("agent:terminal-control-response", {
    id,
    ok,
    result: cloneForIpc(result),
    error: errorMessage,
  });
}

const WEBVIEW_CONTROL_TOOL_NAMES = new Set([
  "webview_eval",
  "webview_click",
  "webview_type",
  "webview_snapshot",
  "webview_console",
]);

function isWebviewControlToolName(toolName?: string) {
  return Boolean(toolName && WEBVIEW_CONTROL_TOOL_NAMES.has(toolName));
}

const TERMINAL_CONTROL_TOOL_NAMES = new Set([
  "terminal_snapshot",
  "terminal_write",
]);

function isTerminalControlToolName(toolName?: string) {
  return Boolean(toolName && TERMINAL_CONTROL_TOOL_NAMES.has(toolName));
}

function extractWebviewControlTabId(toolInput?: string) {
  if (!toolInput?.trim()) return "";
  try {
    const parsed = JSON.parse(toolInput) as Record<string, unknown>;
    return stringArg(parsed.tabId).trim();
  } catch {
    return "";
  }
}

function extractTerminalControlTabId(toolInput?: string) {
  if (!toolInput?.trim()) return "";
  try {
    const parsed = JSON.parse(toolInput) as Record<string, unknown>;
    return stringArg(parsed.tabId).trim();
  } catch {
    return "";
  }
}

function resetWebviewControlIndicator(tabId?: string) {
  if (tabId && activeWebviewControlTabId.value !== tabId) return;
  activeWebviewControlTabId.value = "";
  activeWebviewControlRequestId.value = "";
  activeWebviewControlQueueCount.value = 0;
}

function clearActiveWebviewControlIndicator(tabId?: string) {
  if (tabId && activeWebviewControlTabId.value !== tabId) return;
  activeWebviewControlTabId.value = "";
  activeWebviewControlRequestId.value = "";
}

function setActiveWebviewControlIndicator(tabId: string, requestId?: string) {
  const nextTabId = tabId.trim();
  if (!nextTabId) return;
  activeWebviewControlTabId.value = nextTabId;
  if (requestId) activeWebviewControlRequestId.value = requestId;
}

function incrementWebviewControlQueue() {
  activeWebviewControlQueueCount.value += 1;
}

function decrementWebviewControlQueue() {
  activeWebviewControlQueueCount.value = Math.max(
    0,
    activeWebviewControlQueueCount.value - 1,
  );
  if (
    activeWebviewControlQueueCount.value === 0 &&
    !activeWebviewControlRequestId.value
  ) {
    activeWebviewControlTabId.value = "";
  }
}

function resetTerminalControlIndicator(tabId?: string) {
  if (tabId && activeTerminalControlTabId.value !== tabId) return;
  activeTerminalControlTabId.value = "";
  activeTerminalControlRequestId.value = "";
  activeTerminalControlQueueCount.value = 0;
}

function setActiveTerminalControlIndicator(tabId: string, requestId?: string) {
  const nextTabId = tabId.trim();
  if (!nextTabId) return;
  activeTerminalControlTabId.value = nextTabId;
  if (requestId) activeTerminalControlRequestId.value = requestId;
}

function incrementTerminalControlQueue() {
  activeTerminalControlQueueCount.value += 1;
}

function decrementTerminalControlQueue() {
  activeTerminalControlQueueCount.value = Math.max(
    0,
    activeTerminalControlQueueCount.value - 1,
  );
  if (
    activeTerminalControlQueueCount.value === 0 &&
    !activeTerminalControlRequestId.value
  ) {
    activeTerminalControlTabId.value = "";
  }
}

function numberArg(value: unknown, fallback: number) {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function stringArg(value: unknown) {
  return typeof value === "string" ? value : "";
}

function boolArg(value: unknown, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string")
    return ["true", "1", "yes", "on"].includes(value.trim().toLowerCase());
  return fallback;
}

function waitMs(ms: number) {
  const delay = Math.min(Math.max(Math.round(ms), 0), 10_000);
  return new Promise((resolve) => window.setTimeout(resolve, delay));
}

function terminalPanelBySessionTabId(sessionId: string, tabId: string) {
  if (!sessionId || !tabId) return null;
  return terminalPanelRefs.value[`${sessionId}:${tabId}`] ?? null;
}

function terminalPanelByTabId(tabId: string) {
  const sessionId =
    currentSession.value?.id ?? projectSideTabsSessionId.value ?? "";
  return terminalPanelBySessionTabId(sessionId, tabId);
}

function activeTerminalControlTab() {
  const activeTab = activeProjectSideTab.value;
  if (activeTab?.type === "terminal") return activeTab;
  return (
    projectSideTabs.value.find((tab) => tab.type === "terminal") ??
    Object.values(projectSideSessionCaches.value)
      .flatMap((cache) => cache.tabs)
      .find((tab) => tab.type === "terminal") ??
    null
  );
}

function requireControlTerminal(args: Record<string, unknown>) {
  const tabId = stringArg(args.tabId).trim();
  const tab = tabId ? browserTabById(tabId) : activeTerminalControlTab();
  if (!tab || tab.type !== "terminal") throw new Error("No terminal tab found");
  const panel = terminalPanelByTabId(tab.id);
  if (!panel) throw new Error("Terminal panel is not mounted");
  return { tab, panel };
}

async function handleTerminalControlRequest(payload: {
  id?: string;
  action?: string;
  args?: Record<string, unknown>;
}) {
  const id = stringArg(payload?.id).trim();
  if (!id) return;
  incrementTerminalControlQueue();
  try {
    const args =
      payload.args &&
      typeof payload.args === "object" &&
      !Array.isArray(payload.args)
        ? payload.args
        : {};
    const { tab, panel } = requireControlTerminal(args);
    setActiveTerminalControlIndicator(tab.id, id);
    let result: unknown;
    if (payload.action === "terminal_snapshot") {
      result = panel.terminalSnapshot?.({
        lines: numberArg(args.lines, 120),
        includeHistory: boolArg(args.includeHistory, true),
      });
    } else if (payload.action === "terminal_write") {
      const text = stringArg(args.text);
      if (!text) throw new Error("text is empty");
      result = await panel.writeTerminal?.(
        text,
        boolArg(args.pressEnter, false),
        numberArg(args.waitAfterMs, 150),
      );
    } else {
      throw new Error(`Unknown terminal action: ${payload.action}`);
    }
    terminalControlSendResponse(id, true, result);
  } catch (e) {
    terminalControlSendResponse(id, false, undefined, formatError(e));
  } finally {
    decrementTerminalControlQueue();
  }
}

function requireControlWebview(args: Record<string, unknown>) {
  const tabId = stringArg(args.tabId).trim();
  const tab = tabId ? browserTabById(tabId) : activeBrowserControlTab();
  if (!tab || tab.type !== "browser") throw new Error("No browser tab found");
  const webview = browserWebview(tab.id);
  if (!webview) throw new Error("No webview instance found");
  if (!tab.webviewReady || typeof webview.executeJavaScript !== "function")
    throw new Error("Webview is not ready");
  return { tab, webview };
}

async function runWebviewEval(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const code = stringArg(args.code);
  if (!code.trim()) throw new Error("code is empty");
  return await webview.executeJavaScript?.(code);
}

async function runWebviewSnapshot(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const limit = Math.min(
    Math.max(Math.round(numberArg(args.limit, 80)), 1),
    200,
  );
  return await webview.executeJavaScript?.(`
(() => {
  const limit = ${JSON.stringify(limit)};
  const candidateSelector = [
    'a[href]', 'button', 'input', 'textarea', 'select', '[role="button"]', '[role="link"]',
    '[contenteditable="true"]', '[onclick]', '[tabindex]:not([tabindex="-1"])'
  ].join(',');
  const cssEscape = (value) => {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  };
  const textOf = (el) => (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().replace(/\\s+/g, ' ');
  const selectorOf = (el) => {
    if (el.id) return '#' + cssEscape(el.id);
    const name = el.getAttribute('name');
    if (name) return el.tagName.toLowerCase() + '[name="' + String(name).replace(/"/g, '\\\"') + '"]';
    const aria = el.getAttribute('aria-label');
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + String(aria).replace(/"/g, '\\\"') + '"]';
    const classes = String(el.className || '').split(/\\s+/).filter(Boolean).slice(0, 3);
    if (classes.length) return el.tagName.toLowerCase() + '.' + classes.map(cssEscape).join('.');
    return el.tagName.toLowerCase();
  };
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const elements = [];
  for (const el of Array.from(document.querySelectorAll(candidateSelector))) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    if (!rect.width || !rect.height) continue;
    if (rect.bottom < 0 || rect.right < 0 || rect.top > viewportHeight || rect.left > viewportWidth) continue;
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    elements.push({
      index: elements.length + 1,
      tag: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      text: textOf(el).slice(0, 160),
      type: el.getAttribute('type') || undefined,
      role: el.getAttribute('role') || undefined,
      href: el.href || undefined,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
    if (elements.length >= limit) break;
  }
  return {
    url: location.href,
    title: document.title,
    viewport: { width: viewportWidth, height: viewportHeight },
    elements,
  };
})()
`);
}

async function locateWebviewClickTarget(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const selector = stringArg(args.selector).trim();
  const text = stringArg(args.text).trim();
  const x = args.x;
  const y = args.y;

  if (
    typeof x === "number" &&
    typeof y === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y)
  ) {
    return { ok: true, x, y, mode: "coordinates" };
  }

  return await webview.executeJavaScript?.(`
(async () => {
  const selector = ${JSON.stringify(selector)};
  const text = ${JSON.stringify(text)};
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const textOf = (el) => (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().replace(/\\s+/g, ' ');
  let el = null;
  let matchedElements = [];
  if (selector) {
    try {
      matchedElements = Array.from(document.querySelectorAll(selector)).filter(visible);
      el = matchedElements[0] || null;
    } catch (error) {
      return { ok: false, error: 'Invalid selector: ' + (error instanceof Error ? error.message : String(error)) };
    }
  }
  if (!el && text) {
    const candidates = Array.from(document.querySelectorAll('button, a, input, textarea, select, [role="button"], [role="link"], [onclick], [tabindex]:not([tabindex="-1"])'));
    el = candidates.find((item) => visible(item) && textOf(item).includes(text)) || null;
    matchedElements = el ? [el] : [];
  }
  if (!el) return { ok: false, error: 'Element not found' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  el.focus?.();

  const markerPrefix = '__forge_webview_click_marker__';
  document.querySelectorAll('[data-forge-click-marker="true"]').forEach((item) => item.remove());
  const markerElements = (matchedElements.length ? matchedElements : [el])
    .filter(visible)
    .slice(0, 24)
    .map((item, index) => {
      const itemRect = item.getBoundingClientRect();
      const itemCx = itemRect.left + itemRect.width / 2;
      const itemCy = itemRect.top + itemRect.height / 2;
      const marker = document.createElement('div');
      marker.id = markerPrefix + index;
      marker.dataset.forgeClickMarker = 'true';
      marker.setAttribute('aria-hidden', 'true');
      marker.style.position = 'fixed';
      marker.style.left = itemCx + 'px';
      marker.style.top = itemCy + 'px';
      marker.style.zIndex = '2147483647';
      marker.style.width = '32px';
      marker.style.height = '32px';
      marker.style.pointerEvents = 'none';
      marker.style.transform = 'translate(-3px, -3px)';
      marker.style.filter = 'drop-shadow(0 10px 18px rgba(91, 63, 37, 0.18))';
      marker.innerHTML = '<svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7.4 4.8 24.9 15.1 17.1 17.1 21.6 25.4 18.1 27.2 13.7 19.1 8.5 24.8 7.4 4.8Z" fill="#fffdf9" stroke="#3b332b" stroke-width="1.45" stroke-linejoin="round"/><path d="M10 8.4 20.2 14.3" stroke="#b8956a" stroke-width="1.05" stroke-linecap="round" opacity="0.7"/></svg>';
      document.body.appendChild(marker);
      const bounce = marker.animate([
        { transform: 'translate(-3px, -3px)', opacity: 0.9 },
        { transform: 'translate(-3px, -11px)', opacity: 1 },
        { transform: 'translate(-3px, -3px)', opacity: 0.9 }
      ], { duration: 900, iterations: Infinity, easing: 'ease-in-out' });
      const glow = marker.animate([
        { filter: 'drop-shadow(0 10px 18px rgba(91, 63, 37, 0.18))' },
        { filter: 'drop-shadow(0 13px 24px rgba(184, 149, 106, 0.32))' },
        { filter: 'drop-shadow(0 10px 18px rgba(91, 63, 37, 0.18))' }
      ], { duration: 1200, iterations: Infinity, easing: 'ease-in-out' });
      return { marker, bounce, glow };
    });
  await new Promise((resolve) => window.setTimeout(resolve, 3000));
  markerElements.forEach(({ marker, bounce, glow }) => {
    bounce.cancel();
    glow.cancel();
    marker.remove();
  });

  return {
    ok: true,
    x: cx,
    y: cy,
    tag: el.tagName.toLowerCase(),
    text: textOf(el).slice(0, 160),
    matchedCount: matchedElements.length,
  };
})()
`);
}

async function dispatchWebviewDomClick(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const selector = stringArg(args.selector).trim();
  const text = stringArg(args.text).trim();
  return await webview.executeJavaScript?.(`
(() => {
  const selector = ${JSON.stringify(selector)};
  const text = ${JSON.stringify(text)};
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const textOf = (el) => (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().replace(/\\s+/g, ' ');
  let el = null;
  if (selector) el = document.querySelector(selector);
  if (!el && text) {
    const candidates = Array.from(document.querySelectorAll('button, a, input, textarea, select, [role="button"], [role="link"], [onclick], [tabindex]:not([tabindex="-1"])'));
    el = candidates.find((item) => visible(item) && textOf(item).includes(text)) || null;
  }
  if (!el) return { ok: false, error: 'Element not found' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  el.focus?.();
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }));
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }));
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }));
  return { ok: true, x: cx, y: cy, tag: el.tagName.toLowerCase(), text: textOf(el).slice(0, 160), fallback: 'dom-click' };
})()
`);
}

async function runWebviewClick(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const target = (await locateWebviewClickTarget(webview, args)) as
    | {
        ok?: boolean;
        error?: string;
        x?: number;
        y?: number;
        mode?: string;
        [key: string]: unknown;
      }
    | undefined;
  if (!target?.ok) throw new Error(target?.error || "Click target not found");
  if (
    typeof target.x === "number" &&
    typeof target.y === "number" &&
    webview.sendInputEvent
  ) {
    webview.sendInputEvent({
      type: "mouseMove",
      x: Math.round(target.x),
      y: Math.round(target.y),
    });
    webview.sendInputEvent({
      type: "mouseDown",
      x: Math.round(target.x),
      y: Math.round(target.y),
      button: "left",
      clickCount: 1,
    });
    webview.sendInputEvent({
      type: "mouseUp",
      x: Math.round(target.x),
      y: Math.round(target.y),
      button: "left",
      clickCount: 1,
    });
  } else if (target.mode !== "coordinates") {
    const fallbackResult = (await dispatchWebviewDomClick(webview, args)) as
      | { ok?: boolean; error?: string; [key: string]: unknown }
      | undefined;
    if (!fallbackResult?.ok)
      throw new Error(fallbackResult?.error || "DOM click failed");
    Object.assign(target, fallbackResult);
  }
  await waitMs(numberArg(args.waitAfterMs, 300));
  return { ok: true, ...target };
}

async function runWebviewType(
  webview: ElectronWebviewElement,
  args: Record<string, unknown>,
) {
  const selector = stringArg(args.selector).trim();
  const text = stringArg(args.text);
  if (!selector) throw new Error("selector is empty");
  const clear = boolArg(args.clear, false);
  const result = (await webview.executeJavaScript?.(`
(() => {
  const selector = ${JSON.stringify(selector)};
  const inputText = ${JSON.stringify(text)};
  const shouldClear = ${JSON.stringify(clear)};
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: 'Element not found' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.focus?.();
  const dispatchInputEvents = () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const nextValue = shouldClear ? inputText : String(el.value || '') + inputText;
    if (setter) setter.call(el, nextValue);
    else el.value = nextValue;
    dispatchInputEvents();
    return { ok: true, value: el.value, tag: el.tagName.toLowerCase() };
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    if (shouldClear) el.textContent = '';
    document.execCommand('insertText', false, inputText);
    dispatchInputEvents();
    return { ok: true, text: el.innerText, tag: el.tagName.toLowerCase() };
  }
  return { ok: false, error: 'Element is not editable' };
})()
`)) as { ok?: boolean; error?: string; [key: string]: unknown } | undefined;
  if (!result?.ok) throw new Error(result?.error || "Failed to type text");
  if (boolArg(args.pressEnter, false) && webview.sendInputEvent) {
    webview.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
    webview.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  }
  await waitMs(numberArg(args.waitAfterMs, 200));
  return { ok: true, ...result };
}

async function runWebviewConsole(
  tab: ProjectSideTab,
  args: Record<string, unknown>,
) {
  const limit = Math.min(
    Math.max(Math.round(numberArg(args.limit, 100)), 1),
    500,
  );
  const levelFilter = String(args.level ?? "all")
    .trim()
    .toLowerCase();
  const clear = boolArg(args.clear, false);
  const logs = browserConsoleLogsForTab(tab.id);
  const filtered =
    levelFilter === "all"
      ? logs
      : logs.filter(
          (entry) =>
            entry.levelLabel === levelFilter ||
            (levelFilter === "warning" && entry.levelLabel === "warning"),
        );
  const entries = filtered.slice(-limit).map((entry) => ({
    id: String(entry.id),
    tabId: String(entry.tabId),
    timestamp: String(entry.timestamp),
    level: Number(entry.level),
    levelLabel: entry.levelLabel,
    message: String(entry.message),
    sourceId: entry.sourceId ? String(entry.sourceId) : undefined,
    line: typeof entry.line === "number" ? entry.line : undefined,
    url: entry.url ? String(entry.url) : undefined,
    title: entry.title ? String(entry.title) : undefined,
  }));
  const payload = {
    tabId: tab.id,
    url: tab.url || tab.webviewSrc || "",
    title: tab.title,
    total: logs.length,
    returned: entries.length,
    level: levelFilter,
    entries,
  };
  if (clear) {
    setBrowserConsoleLogsForTab(tab.id, []);
  }
  return payload;
}

async function waitForSidebar<T>(
  resolve: () => T | null | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = resolve();
    if (value) return value;
    await waitMs(50);
  }
  throw new Error("Sidebar component is not ready");
}

function sidebarTabById(tabId: string, type?: ProjectSideTabType) {
  // Sidebar-open tools are scoped to the activated target session. Never reuse a tab
  // found in another session cache merely because the caller supplied its id.
  const tab = tabId
    ? (projectSideTabs.value.find((item) => item.id === tabId) ?? null)
    : null;
  if (!tab || (type && tab.type !== type)) return null;
  return tab;
}

function parentSessionIdForSidebarThread(threadId: string) {
  if (!threadId) return "";
  if (currentSession.value?.id === threadId) return threadId;
  if (
    currentSession.value?.childSessions?.some((child) => child.id === threadId)
  ) {
    return currentSession.value.id;
  }
  if (sessions.value.some((session) => session.id === threadId))
    return threadId;
  if (sessionCache.has(threadId)) return threadId;
  for (const [sessionId, session] of sessionCache.entries()) {
    if (session.childSessions?.some((child) => child.id === threadId))
      return sessionId;
  }
  for (const [sessionId, cache] of Object.entries(
    projectSideSessionCaches.value,
  )) {
    if (
      cache.tabs.some(
        (tab) =>
          tab.type === "side_chat" &&
          (tab.sessionId === threadId || tab.id === threadId),
      )
    ) {
      return sessionId;
    }
  }
  return "";
}

function sidebarSessionIdForWorkspaceRoot(workspaceRoot: string) {
  const normalizedRoot = workspaceRoot.trim();
  if (!normalizedRoot) return "";
  const projectId =
    projects.value.find((project) => project.rootPath === normalizedRoot)?.id ??
    "";
  if (!projectId) return "";
  if (currentSession.value?.projectId === projectId)
    return currentSession.value.id;
  for (const [sessionId, session] of sessionCache.entries()) {
    if (session.projectId === projectId) return sessionId;
  }
  return (
    sessions.value.find((session) => session.projectId === projectId)?.id ?? ""
  );
}

async function activateSidebarControlSession(args: Record<string, unknown>) {
  const targetThreadId = stringArg(args.targetThreadId).trim();
  const workspaceRoot = stringArg(args.workspaceRoot).trim();
  const targetSessionId =
    parentSessionIdForSidebarThread(targetThreadId) ||
    sidebarSessionIdForWorkspaceRoot(workspaceRoot);

  if (targetSessionId && currentSession.value?.id !== targetSessionId) {
    await selectSession(targetSessionId);
  }
  if (!currentSession.value) throw new Error(t("agent.selectSessionFirst"));
  if (targetThreadId && !targetSessionId) {
    throw new Error("Sidebar target conversation is unavailable");
  }
  if (workspaceRoot && contextProject.value?.rootPath !== workspaceRoot) {
    throw new Error("Sidebar target project is unavailable");
  }
  return currentSession.value.id;
}

async function handleSidebarControlRequest(
  payload: SidebarControlRequestPayload,
) {
  const id = stringArg(payload?.id).trim();
  if (!id) return;
  try {
    const args =
      payload.args &&
      typeof payload.args === "object" &&
      !Array.isArray(payload.args)
        ? payload.args
        : {};
    const action = stringArg(payload.action).trim();
    const targetSessionId = await activateSidebarControlSession(args);

    projectSidePanelOpen.value = true;
    gitControlPanelOpen.value = false;
    parallelPanelOpen.value = false;

    if (action === "open_terminal") {
      const tab =
        sidebarTabById(stringArg(args.tabId).trim(), "terminal") ??
        addProjectSideTab("terminal", { title: stringArg(args.title) });
      if (!tab) throw new Error("Unable to open sidebar terminal");
      activateProjectSideTab(tab);
      const command = stringArg(args.command).trim();
      if (!command) throw new Error("command is empty");
      const panel = await waitForSidebar(() =>
        terminalPanelBySessionTabId(targetSessionId, tab.id),
      );
      const result = await panel.writeTerminal?.(
        command,
        true,
        numberArg(args.waitAfterMs, 300),
      );
      sidebarControlSendResponse(id, true, {
        type: "terminal",
        tabId: tab.id,
        command,
        result,
      });
      return;
    }

    if (action === "open_subconversation") {
      const tab =
        sidebarTabById(stringArg(args.tabId).trim(), "side_chat") ??
        addProjectSideTab("side_chat", { title: stringArg(args.title) });
      if (!tab) throw new Error("Unable to open sidebar child conversation");
      activateProjectSideTab(tab);
      const prompt = stringArg(args.prompt).trim();
      if (!prompt) throw new Error("prompt is empty");
      const draft = sideChatDraft(tab.id);
      draft.input = prompt;
      await nextTick();
      await sendSideChatMessage(tab);
      sidebarControlSendResponse(id, true, {
        type: "subconversation",
        tabId: tab.id,
        sessionId: draft.session?.id,
        prompt,
      });
      return;
    }

    if (action === "open_browser") {
      const requestedUrl = stringArg(args.url).trim();
      if (!requestedUrl) throw new Error("url is empty");
      const requestedAspectRatio = stringArg(args.aspectRatio).trim();
      const aspectRatio = requestedAspectRatio
        ? browserAspectRatioOption(requestedAspectRatio)
        : null;
      if (requestedAspectRatio && aspectRatio?.id !== requestedAspectRatio) {
        throw new Error(
          `Unknown browser aspect ratio: ${requestedAspectRatio}`,
        );
      }
      const tab =
        sidebarTabById(stringArg(args.tabId).trim(), "browser") ??
        addProjectSideTab("browser", {
          title: stringArg(args.title),
          url: requestedUrl,
        });
      if (!tab) throw new Error("Unable to open sidebar browser");
      if (aspectRatio)
        applyProjectSideTabPatch(tab, { browserAspectRatio: aspectRatio.id });
      activateProjectSideTab(tab);
      loadBrowserTab(tab, requestedUrl);
      cacheCurrentProjectSideTabsState();
      await nextTick();
      sidebarControlSendResponse(id, true, {
        type: "browser",
        tabId: tab.id,
        url: tab.webviewSrc || tab.url,
        aspectRatio: browserAspectRatioOption(tab.browserAspectRatio).id,
      });
      return;
    }

    if (action === "open_file_parser") {
      const attachment = args.attachment as MessageAttachment | undefined;
      if (!attachment?.name || !attachment.data)
        throw new Error("file attachment is empty");
      const tab =
        sidebarTabById(stringArg(args.tabId).trim(), "file_viewer") ??
        addProjectSideTab("file_viewer", {
          title: stringArg(args.title) || attachment.name,
        });
      if (!tab) throw new Error("Unable to open sidebar file parser");
      activateProjectSideTab(tab);
      tab.fileViewerAttachment = cloneMessageAttachments([attachment])[0];
      tab.fileViewerPath =
        stringArg(args.path || args.filePath).trim() ||
        tab.fileViewerAttachment?.filePath ||
        "";
      cacheCurrentProjectSideTabsState();
      sidebarControlSendResponse(id, true, {
        type: "file_parser",
        tabId: tab.id,
        path: tab.fileViewerPath,
        name: attachment.name,
      });
      return;
    }

    throw new Error(`Unknown sidebar action: ${action}`);
  } catch (e) {
    sidebarControlSendResponse(id, false, undefined, formatError(e));
  }
}

async function handleWebviewControlRequest(
  payload: WebviewControlRequestPayload,
) {
  const id = stringArg(payload?.id).trim();
  if (!id) return;
  incrementWebviewControlQueue();
  try {
    const args =
      payload.args &&
      typeof payload.args === "object" &&
      !Array.isArray(payload.args)
        ? payload.args
        : {};
    const { tab, webview } = requireControlWebview(args);
    setActiveWebviewControlIndicator(tab.id, id);
    let result: unknown;
    if (payload.action === "webview_eval") {
      result = await runWebviewEval(webview, args);
    } else if (payload.action === "webview_snapshot") {
      result = await runWebviewSnapshot(webview, args);
    } else if (payload.action === "webview_click") {
      result = await runWebviewClick(webview, args);
    } else if (payload.action === "webview_type") {
      result = await runWebviewType(webview, args);
    } else if (payload.action === "webview_console") {
      result = await runWebviewConsole(tab, args);
    } else {
      throw new Error(`Unknown webview action: ${payload.action}`);
    }
    webviewControlSendResponse(id, true, result);
  } catch (e) {
    webviewControlSendResponse(id, false, undefined, formatError(e));
  } finally {
    decrementWebviewControlQueue();
  }
}

function scheduleMainErrorAutoClose(message: string) {
  if (mainErrorAutoCloseTimer) {
    window.clearTimeout(mainErrorAutoCloseTimer);
    mainErrorAutoCloseTimer = null;
  }
  if (!message) return;
  mainErrorAutoCloseTimer = window.setTimeout(() => {
    if (error.value === message) error.value = "";
    mainErrorAutoCloseTimer = null;
  }, ERROR_AUTO_CLOSE_MS);
}

function setSideChatError(tabId: string, message: string) {
  const draft = sideChatDraft(tabId);
  draft.error = message;
  const existing = sideErrorAutoCloseTimers.get(tabId);
  if (existing) {
    window.clearTimeout(existing.timer);
    sideErrorAutoCloseTimers.delete(tabId);
  }
  if (!message) return;
  const timer = window.setTimeout(() => {
    const latestDraft = sideChatDrafts.value[tabId];
    if (latestDraft?.error === message) latestDraft.error = "";
    sideErrorAutoCloseTimers.delete(tabId);
  }, ERROR_AUTO_CLOSE_MS);
  sideErrorAutoCloseTimers.set(tabId, { message, timer });
}

function messageCopyText(msg: ChatMessage) {
  return msg.content.trim();
}

async function writeTextToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      document.body.removeChild(textarea);
      return copied;
    } catch {
      return false;
    }
  }
}

async function copyMessage(msg: ChatMessage) {
  const text = messageCopyText(msg);
  if (!text) return;
  const copied = await writeTextToClipboard(text);
  if (copied) {
    toast.show(t("agent.messageCopied"), "success");
  } else {
    toast.show(formatError(new Error("Copy failed")), "error");
  }
}

function formatSessionTime(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(i18n.locale.value === "en" ? "en-US" : "zh-CN", {
    hour12: false,
  });
}

function formatConversationDocument(session: AgentSession) {
  const project =
    projects.value.find((item) => item.id === session.projectId) ??
    contextProject.value;
  const lines: string[] = [];
  lines.push(`# ${translateSessionTitle(i18n, session.title) || "当前会话"}`);
  lines.push("");
  if (project?.name) lines.push(`- 项目：${project.name}`);
  if (project?.rootPath) lines.push(`- 项目路径：${project.rootPath}`);
  if (session.description) lines.push(`- 会话描述：${session.description}`);
  lines.push(`- 导出时间：${formatSessionTime(new Date().toISOString())}`);
  lines.push("");
  lines.push("---");
  lines.push("");

  if (!session.messages.length) {
    lines.push("暂无会话内容。");
    return lines.join("\n");
  }

  session.messages.forEach((message, index) => {
    const roleLabel =
      message.role === "user"
        ? "用户"
        : message.role === "assistant"
          ? "助手"
          : message.role;
    lines.push(`## ${index + 1}. ${roleLabel}`);
    if (message.createdAt)
      lines.push(`时间：${formatSessionTime(message.createdAt)}`);
    if (message.attachments?.length) {
      lines.push(
        `附件：${message.attachments.map((attachment) => attachment.name).join("、")}`,
      );
    }
    lines.push("");
    lines.push(message.content?.trim() || "（无文本内容）");
    lines.push("");
  });

  return lines.join("\n").trimEnd();
}

function hasConversationContent(session: AgentSession | null | undefined) {
  return Boolean(
    session?.messages?.some(
      (message) =>
        message.content?.trim() || (message.attachments?.length ?? 0) > 0,
    ),
  );
}

function ensureCurrentConversationHasContent() {
  if (!currentSession.value) {
    toast.show("请先选择一个会话", "info");
    return false;
  }
  if (!hasConversationContent(currentSession.value)) {
    toast.show("当前会话暂无内容", "info");
    return false;
  }
  return true;
}

async function copyCurrentConversation() {
  const session = currentSession.value;
  if (!ensureCurrentConversationHasContent() || !session) return;
  const documentText = formatConversationDocument(session);
  const copied = await writeTextToClipboard(documentText);
  if (copied) {
    toast.show("当前会话已复制为标准文档", "success");
  } else {
    toast.show(formatError(new Error("Copy failed")), "error");
  }
}

/**
 * 「导出当前会话为md文件」：弹系统保存框，把展开后的完整会话写到用户选定路径。
 *
 * 正文复用 formatConversationDocument —— 与「复制当前会话(md格式)」是同一份内容，
 * 用户从这两个入口拿到的排版必须一致；主进程只负责弹框与落盘。
 * 默认文件名用会话标题，默认目录给当前项目根路径。
 */
async function exportCurrentConversationMarkdown() {
  const session = currentSession.value;
  if (!ensureCurrentConversationHasContent() || !session) return;
  if (!isElectronRuntime) {
    toast.show(
      t("agent.exportCurrentConversationMarkdownUnsupported"),
      "info",
    );
    return;
  }
  const content = formatConversationDocument(session);
  const title =
    translateSessionTitle(i18n, session.title).trim() ||
    (i18n.locale.value === "en" ? "conversation" : "会话记录");
  const project =
    projects.value.find((item) => item.id === session.projectId) ??
    contextProject.value;
  try {
    const savedPath = await bridge.agent.exportSessionMarkdown({
      title,
      content,
      defaultDir: project?.rootPath || undefined,
    });
    if (!savedPath) return;
    toast.show(
      t("agent.exportCurrentConversationMarkdownSuccess", { path: savedPath }),
      "success",
      6000,
    );
  } catch (e) {
    toast.show(
      t("agent.exportCurrentConversationMarkdownFailed", {
        message: formatError(e),
      }),
      "error",
    );
  }
}

async function shareCurrentConversation() {
  const url = INTRODUCTION_URL;
  const copied = await writeTextToClipboard(url);
  shareDialogUrl.value = url;
  shareDialogCopied.value = copied;
  shareDialogOpen.value = true;
  if (copied) {
    toast.show("分享地址已复制", "success");
  } else {
    toast.show(formatError(new Error("Copy failed")), "error");
  }
}

function closeShareDialog() {
  shareDialogOpen.value = false;
}

async function jumpToOfficialWebsite() {
  const url = shareDialogUrl.value || INTRODUCTION_URL;
  try {
    if (isElectronRuntime) {
      await bridge.app.openExternal(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    closeShareDialog();
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

async function copyShareDialogUrl() {
  if (!shareDialogUrl.value) return;
  const copied = await writeTextToClipboard(shareDialogUrl.value);
  shareDialogCopied.value = copied;
  toast.show(
    copied ? "分享地址已复制" : formatError(new Error("Copy failed")),
    copied ? "success" : "error",
  );
}

function escapeSvgText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function posterTextUnit(char: string) {
  // SVG <text> 不会自动换行。中文、全角标点的实际占宽明显大于英文，
  // 用“视觉宽度单位”切行，避免海报预览里中文内容冲出气泡边界。
  if (/[^\x00-\xff]/.test(char)) return 2;
  if (/\s/.test(char)) return 0.65;
  if (/[MW@#%&]/.test(char)) return 1.35;
  if (/[A-Z]/.test(char)) return 1.12;
  if (/[ilI.,;:'`|!]/.test(char)) return 0.55;
  return 1;
}

function wrapPosterText(value: string, maxUnits: number, maxLines = 18) {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\t/g, "  ").trim();
  if (!normalized) return ["（无文本内容）"];
  const lines: string[] = [];
  let truncated = false;

  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) {
      lines.push("");
    } else {
      let current = "";
      let currentUnits = 0;
      for (const char of Array.from(line)) {
        const unit = posterTextUnit(char);
        if (current && currentUnits + unit > maxUnits) {
          lines.push(current.trimEnd());
          if (lines.length >= maxLines) {
            truncated = true;
            break;
          }
          current = char.trimStart();
          currentUnits = posterTextUnit(current);
        } else {
          current += char;
          currentUnits += unit;
        }
      }
      if (truncated) break;
      if (current || !lines.length) lines.push(current.trimEnd());
    }
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }
  }

  if (lines.length > maxLines) lines.length = maxLines;
  const renderedText = lines.join("\n");
  if (truncated || normalized.length > renderedText.length) {
    const lastIndex = Math.max(0, lines.length - 1);
    lines[lastIndex] = `${lines[lastIndex].replace(/…$/, "")}…`;
  }
  return lines;
}

function posterRoleLabel(role: ChatMessage["role"]) {
  if (role === "user") return i18n.locale.value === "en" ? "User" : "用户";
  if (role === "assistant")
    return i18n.locale.value === "en" ? "Assistant" : "助手";
  return role;
}

function posterTextBlock(
  lines: string[],
  x: number,
  y: number,
  options: {
    color?: string;
    size?: number;
    weight?: number | string;
    lineHeight?: number;
  } = {},
) {
  const color = options.color ?? "#3b332b";
  const size = options.size ?? 17;
  const weight = options.weight ?? 760;
  const lineHeight = options.lineHeight ?? 27;
  return `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif">${lines
    .map(
      (line, index) =>
        `<tspan x="${x}" dy="${index === 0 ? 0 : lineHeight}">${escapeSvgText(line)}</tspan>`,
    )
    .join("")}</text>`;
}

function buildConversationPosterSvg(_source: HTMLElement) {
  const width = 920;
  const padding = 34;
  const cardWidth = width - padding * 2;
  const messages = currentSession.value?.messages ?? [];
  const title = contextSessionTitle.value || t("agent.shareConversationPoster");
  const project = contextProject.value?.name ?? "8-forge-ai";
  const time = formatSessionTime(new Date().toISOString());
  const maxMessages = 18;
  const visibleMessages = messages.slice(-maxMessages);
  let y = 132;
  const parts: string[] = [];

  for (const message of visibleMessages) {
    const role = posterRoleLabel(message.role);
    const isUser = message.role === "user";
    const contentLines = wrapPosterText(
      message.content || "",
      42,
      isUser ? 8 : 18,
    );
    const attachmentLine = message.attachments?.length
      ? `附件：${message.attachments.map((attachment) => attachment.name).join("、")}`
      : "";
    const lineCount = contentLines.length + (attachmentLine ? 1 : 0);
    const cardHeight = Math.max(108, 58 + lineCount * 27 + 28);
    const currentCardWidth = isUser
      ? Math.min(cardWidth * 0.76, 640)
      : cardWidth;
    const cardX = isUser ? width - padding - currentCardWidth : padding;
    const fill = isUser ? "#f8efe2" : "#fffefa";
    const stroke = isUser ? "#dfc7aa" : "#eadfce";
    parts.push(
      `<rect x="${cardX}" y="${y}" width="${currentCardWidth}" height="${cardHeight}" rx="22" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/>`,
    );
    parts.push(
      `<text x="${cardX + 24}" y="${y + 32}" fill="#9c8f80" font-size="14" font-weight="850" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif">${escapeSvgText(role)}</text>`,
    );
    if (message.createdAt) {
      parts.push(
        `<text x="${cardX + currentCardWidth - 24}" y="${y + 32}" text-anchor="end" fill="#b1a596" font-size="13" font-weight="720" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">${escapeSvgText(formatSessionTime(message.createdAt))}</text>`,
      );
    }
    parts.push(
      posterTextBlock(contentLines, cardX + 24, y + 66, {
        color: "#342d26",
        size: 18,
        weight: 780,
        lineHeight: 29,
      }),
    );
    if (attachmentLine) {
      parts.push(
        posterTextBlock(
          [attachmentLine],
          cardX + 24,
          y + 66 + contentLines.length * 29 + 4,
          { color: "#9d7b50", size: 14, weight: 800, lineHeight: 22 },
        ),
      );
    }
    y += cardHeight + 22;
  }

  if (!visibleMessages.length) {
    parts.push(
      `<rect x="${padding}" y="${y}" width="${cardWidth}" height="150" rx="22" fill="#fffefa" stroke="#eadfce" stroke-width="1.2"/>`,
    );
    parts.push(
      posterTextBlock([t("agent.emptyChat")], padding + 28, y + 78, {
        color: "#9c8f80",
        size: 18,
        weight: 780,
      }),
    );
    y += 172;
  }

  if (messages.length > visibleMessages.length) {
    parts.push(
      `<text x="${width / 2}" y="${y + 8}" text-anchor="middle" fill="#9d7b50" font-size="14" font-weight="850" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif">${escapeSvgText(`已省略前 ${messages.length - visibleMessages.length} 条较早消息`)}</text>`,
    );
    y += 34;
  }

  const height = Math.min(Math.max(y + 46, 520), 12000);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="posterBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fffdf9"/>
      <stop offset="100%" stop-color="#f3e8d8"/>
    </linearGradient>
    <filter id="softShadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#5b3f25" flood-opacity="0.10"/>
    </filter>
  </defs>
  <rect width="100%" height="100%" rx="30" fill="url(#posterBg)"/>
  <circle cx="72" cy="62" r="36" fill="#ead8bd" opacity="0.55"/>
  <text x="${padding}" y="46" fill="#342d26" font-size="25" font-weight="900" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif">${escapeSvgText(title)}</text>
  <text x="${padding}" y="78" fill="#9d7b50" font-size="15" font-weight="800" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif">${escapeSvgText(`${project} · ${time}`)}</text>
  <g filter="url(#softShadow)">${parts.join("\n")}</g>
  <text x="${width - padding}" y="${height - 26}" text-anchor="end" fill="#b8956a" font-size="13" font-weight="850" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">8-forge-ai</text>
</svg>`;
}

function svgToPngDataUrl(svg: string, width: number, height: number) {
  return new Promise<string>((resolve, reject) => {
    const image = new Image();
    const svgUrl = URL.createObjectURL(
      new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
    );
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas unavailable");
        context.fillStyle = "#fffdf9";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0);
        URL.revokeObjectURL(svgUrl);
        resolve(canvas.toDataURL("image/png"));
      } catch (e) {
        URL.revokeObjectURL(svgUrl);
        reject(e);
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(svgUrl);
      reject(new Error("Poster generation failed"));
    };
    image.src = svgUrl;
  });
}

async function shareConversationPoster() {
  if (!ensureCurrentConversationHasContent()) return;
  const source = mainChatPosterSourceEl.value;
  if (!source) {
    toast.show(t("agent.selectSessionFirst"), "info");
    return;
  }
  conversationPosterLoading.value = true;
  try {
    await nextTick();
    const svg = buildConversationPosterSvg(source);
    const match = svg.match(/width="(\d+)" height="(\d+)"/);
    const width = Number(match?.[1] ?? 900);
    const height = Number(match?.[2] ?? 1200);
    if (conversationPosterUrl.value)
      URL.revokeObjectURL(conversationPosterUrl.value);
    conversationPosterUrl.value = await svgToPngDataUrl(svg, width, height);
    conversationPosterOpen.value = true;
  } catch (e) {
    toast.show(formatError(e), "error");
  } finally {
    conversationPosterLoading.value = false;
  }
}

function closeConversationPoster() {
  conversationPosterOpen.value = false;
}

function downloadConversationPoster() {
  if (!conversationPosterUrl.value) return;
  const link = document.createElement("a");
  const safeTitle = (contextSessionTitle.value || "conversation")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .slice(0, 60);
  link.href = conversationPosterUrl.value;
  link.download = `${safeTitle || "conversation"}-poster.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function hideImageContextMenu() {
  imageContextMenu.value.visible = false;
}

function clampContextMenuPosition(left: number, top: number) {
  const menuWidth = 136;
  const menuHeight = 44;
  const margin = 8;
  const viewportWidth =
    typeof window === "undefined" ? 1200 : window.innerWidth;
  const viewportHeight =
    typeof window === "undefined" ? 800 : window.innerHeight;
  return {
    left: Math.min(Math.max(left, margin), viewportWidth - menuWidth - margin),
    top: Math.min(Math.max(top, margin), viewportHeight - menuHeight - margin),
  };
}

function handleImageContextMenu(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const img = target?.closest("img") as HTMLImageElement | null;
  if (!img || !img.src) return;
  event.preventDefault();
  event.stopPropagation();
  const position = clampContextMenuPosition(event.clientX, event.clientY);
  imageContextMenu.value = {
    visible: true,
    src: img.currentSrc || img.src,
    left: position.left,
    top: position.top,
  };
}

function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? (result.split(",")[1] ?? "") : result);
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(blob);
  });
}

async function blobFromImageSrc(src: string) {
  const response = await fetch(src);
  const blob = await response.blob();
  if (blob.type === "image/png") return blob;

  const image = new Image();
  image.crossOrigin = "anonymous";
  const loaded = new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Image load failed"));
  });
  image.src = src;
  await loaded;

  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth || image.width;
  canvas.height = image.naturalHeight || image.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(image, 0, 0);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((pngBlob) => {
      if (pngBlob) resolve(pngBlob);
      else reject(new Error("Image conversion failed"));
    }, "image/png");
  });
}

async function copyContextImage() {
  const src = imageContextMenu.value.src;
  if (!src) return;
  hideImageContextMenu();
  try {
    const blob = await blobFromImageSrc(src);
    const mimeType = blob.type || "image/png";
    if (isElectronRuntime) {
      await bridge.app.copyImage({
        mimeType,
        data: await blobToBase64(blob),
      });
    } else {
      await navigator.clipboard.write([
        new ClipboardItem({ [mimeType]: blob }),
      ]);
    }
    toast.show(t("agent.imageCopied"), "success");
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function formatSelectedTextQuote(text: string) {
  const quote = text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `${quote}\n\n`;
}

function appendDraftText(current: string, addition: string) {
  return current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
}

function replaceMessageTail(
  messages: ChatMessage[],
  messageId: string,
  replacement: ChatMessage,
) {
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) return messages;
  return [...messages.slice(0, index), replacement];
}

let selectionFileCheckRequest = 0;

function clearChatTextSelection() {
  selectionFileCheckRequest += 1;
  chatTextSelection.value.visible = false;
  chatTextSelection.value.translating = false;
  chatTextSelection.value.translation = "";
  chatTextSelection.value.translationProvider = "";
  chatTextSelection.value.translationCopied = false;
  chatTextSelection.value.error = "";
  chatTextSelection.value.filePath = "";
  chatTextSelection.value.fileLine = undefined;
  chatTextSelection.value.fileCheckPending = false;
  chatTextSelection.value.openFileMenuOpen = false;
}

function hideChatTextSelection() {
  if (!chatTextSelection.value.visible) return;
  clearChatTextSelection();
}

function updateScrollButtonsState() {
  const el = messagesEl.value;
  if (!el) {
    canScrollToTop.value = false;
    canScrollToBottom.value = false;
    return;
  }
  // 窗口化渲染时上方还有未挂载的更早消息，也要显示「回到顶部」，否则用户无从发现历史内容。
  canScrollToTop.value =
    el.scrollTop > SCROLL_BUTTON_THRESHOLD || mainMessageWindowStart.value > 0;
  canScrollToBottom.value =
    el.scrollHeight - el.scrollTop - el.clientHeight > SCROLL_BUTTON_THRESHOLD;
}

function handleMessagesScroll() {
  hideChatTextSelection();
  updateMainMessagesScrollState();
  updateScrollButtonsState();
  maybeLoadEarlierMainMessages();
}

function scrollChatToTop() {
  const el = messagesEl.value;
  if (!el) return;
  userScrolledUp.value = true;
  // 窗口化渲染下，顶部可能还有未挂载的更早消息：先全部展开，再回到真正的最顶部。
  void expandMainMessagesToStart().then(() => {
    messagesEl.value?.scrollTo({ top: 0, behavior: "smooth" });
  });
}

function scrollChatToBottom() {
  const el = messagesEl.value;
  if (!el) return;
  userScrolledUp.value = false;
  mainAnchorScrollUntil = Date.now() + 700;
  el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
}

watch(
  [
    messagesEl,
    () => currentSession.value?.messages.length ?? 0,
    mainMessageWindowStart,
  ],
  () => {
    void nextTick(updateScrollButtonsState);
  },
);

function isScrollNearBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 10;
}

function handleSideChatMessagesScroll(tabId?: string) {
  hideChatTextSelection();
  if (!tabId || sideChatAutoScrolling.has(tabId)) return;
  const el = tabId.startsWith("parallel-requirement-")
    ? parallelSideChatMessagesEl.value
    : sideChatMessagesElement(tabId);
  if (!el) return;
  sideChatUserScrolledUp.value = {
    ...sideChatUserScrolledUp.value,
    [tabId]: !isScrollNearBottom(el),
  };
}

async function handleChatTextSelection(
  source: ChatTextSelectionSource,
  payload: ChatTextSelectionPayload,
) {
  const text = payload.text.trim();
  if (!text) {
    clearChatTextSelection();
    return;
  }

  const request = ++selectionFileCheckRequest;
  chatTextSelection.value = {
    visible: true,
    text,
    source,
    left: payload.rect.left + payload.rect.width / 2,
    top: payload.rect.top - 8,
    translating: false,
    translation: "",
    translationProvider: "",
    translationCopied: false,
    error: "",
    filePath: "",
    fileLine: undefined,
    fileCheckPending: true,
    openFileMenuOpen: false,
  };

  try {
    const resolved = await bridge.app.resolveSelectionFile({
      rootPath: contextProject.value?.rootPath ?? "",
      selection: text,
    });
    if (
      selectionFileCheckRequest !== request ||
      chatTextSelection.value.text !== text
    )
      return;
    chatTextSelection.value.filePath = resolved?.filePath ?? "";
    chatTextSelection.value.fileLine = resolved?.line;
  } catch {
    // File actions stay hidden when validation is unavailable or fails.
  } finally {
    if (
      selectionFileCheckRequest === request &&
      chatTextSelection.value.text === text
    ) {
      chatTextSelection.value.fileCheckPending = false;
    }
  }
}

function toggleSelectionOpenFileMenu() {
  chatTextSelection.value.openFileMenuOpen =
    !chatTextSelection.value.openFileMenuOpen;
}

async function openSelectedFile(app: "vscode" | "cursor") {
  const filePath = chatTextSelection.value.filePath;
  if (!filePath) return;
  const line = chatTextSelection.value.fileLine;
  const rootPath = contextProject.value?.rootPath ?? "";
  chatTextSelection.value.openFileMenuOpen = false;

  try {
    if (line) {
      await bridge.app.openFileAtLine({ rootPath, filePath, line, app });
    } else {
      await bridge.app.openFilePath({ rootPath, filePath, app });
    }
    clearChatTextSelection();
    window.getSelection()?.removeAllRanges();
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function toWorkspaceRelativePath(rootPath: string, filePath: string) {
  // resolveSelectionFile 返回的是绝对路径；内置代码编辑器需要项目根相对路径。
  // Windows 的绝对路径是 `C:\...`，不能用 startsWith('/') 判绝对路径
  //（否则绝对路径会被当成相对路径直接返回，编辑器在项目根下找不到文件），
  // 也不能只按 '/' 切分。统一交给 path-compat 处理。
  if (!rootPath || !filePath) return filePath;
  if (!isAbsolutePathLike(filePath)) return filePath;
  return toRelativePath(rootPath, filePath);
}

async function openSelectedFileInFinder() {
  const filePath = chatTextSelection.value.filePath;
  if (!filePath) return;
  const rootPath = contextProject.value?.rootPath ?? "";
  chatTextSelection.value.openFileMenuOpen = false;

  try {
    await bridge.app.revealFileInFinder({ rootPath, filePath });
    clearChatTextSelection();
    window.getSelection()?.removeAllRanges();
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

/**
 * 聊天选区菜单：在右侧「文件解析」标签页中直接打开当前选中的文件。
 *
 * 文件解析面板通过 attachment 取内容，因此这里复用工作区附件读取接口
 * （`bridge:read-workspace-file-attachment`）把文件内容读成附件，
 * 再走与消息附件预览相同的 openFileAttachment 打开链路，
 * 文件原始路径一并存到 tab.fileViewerPath，HTML 之类的「浏览器打开」仍可用。
 */
async function openSelectedFileInFileParser() {
  const filePath = chatTextSelection.value.filePath;
  if (!filePath) return;
  const rootPath = contextProject.value?.rootPath ?? "";
  chatTextSelection.value.openFileMenuOpen = false;

  if (!rootPath) {
    toast.show(t("agent.selectSessionFirst"), "info");
    return;
  }

  try {
    const attachment = await bridge.app.readWorkspaceFileAttachment({
      rootPath,
      relativePath: toWorkspaceRelativePath(rootPath, filePath),
    });
    const fileName = attachment?.name || folderBaseName(filePath);
    projectSidePanelOpen.value = true;
    parallelPanelOpen.value = false;
    closeGitControlForSidebarSwitch();
    // 同名文件解析标签页已存在时直接复用，避免同一文件反复开新标签；
    // 只复用自己的标签（标题为文件名），不动「会话附件解析」里的附件预览。
    const tab =
      projectSideTabs.value.find(
        (item) => item.type === "file_viewer" && item.title === fileName,
      ) ?? addProjectSideTab("file_viewer", { title: fileName });
    if (!tab) return;
    activateProjectSideTab(tab);
    tab.fileViewerAttachment = cloneMessageAttachments([
      {
        ...attachment,
        filePath: attachment.filePath || filePath,
        rootPath: attachment.rootPath || rootPath,
      },
    ])[0];
    tab.fileViewerPath = attachment.filePath || filePath;
    cacheCurrentProjectSideTabsState();
    clearChatTextSelection();
    window.getSelection()?.removeAllRanges();
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function openSelectedFileInBuiltinEditor() {
  const filePath = chatTextSelection.value.filePath;
  if (!filePath) return;
  const line = chatTextSelection.value.fileLine;
  const rootPath = contextProject.value?.rootPath ?? "";
  chatTextSelection.value.openFileMenuOpen = false;

  requestOpenBuiltinCodeEditor({
    rootPath,
    filePath: toWorkspaceRelativePath(rootPath, filePath),
    line,
  });
  clearChatTextSelection();
  window.getSelection()?.removeAllRanges();
}

function openTranslateModal() {
  translateModalOpen.value = true;
  translateInput.value = "";
  translateResult.value = "";
  aiTranslateError.value = "";
  translateCopied.value = false;
}

function closeTranslateModal() {
  if (translateLoading.value) return;
  translateModalOpen.value = false;
}

function openMarkdownParseModal() {
  markdownParseModalOpen.value = true;
}

function closeMarkdownParseModal() {
  markdownParseModalOpen.value = false;
}

/**
 * 会话区右下角「截图翻译」按钮：与主进程注册的 ⌘⇧S 全局快捷键走**同一条链路**。
 *
 * 快捷键那边是 `globalShortcut.register(SCREENSHOT_ACCELERATOR)` 直接调
 * `triggerScreenshotCapture()`；这里刻意**不自己实现截图**，而是调
 * `screenshot:capture`（handler 内部同样落到 `triggerScreenshotCapture()`），
 * 由主进程继续负责权限检查、整屏捕获、拉起浮层这三件事。
 * 这样按钮与快捷键共用一份实现，不会出现「两条入口两套参数」的行为分叉
 * （例如按钮漏了屏幕录制权限引导、或浮层开到了非主屏）。
 *
 * 返回值不需要处理：用户取消 / 未授权时返回 null，两种情况都由主进程自己
 * 弹提示或静默结束，这里只要不把异常抛到界面上即可（renderer 静默吞掉）。
 */
function handleScreenshotTranslate() {
  void bridge.screenshot.capture().catch(() => undefined);
}

/**
 * 会话区右下角「滚动截屏」按钮：与主进程 ⌘⇧C 全局快捷键走**同一条链路**。
 *
 * 与 `handleScreenshotTranslate()` 同一套做法（不在渲染层另写截图逻辑），差别只在
 * 落点：滚动截屏的产物是一张长图，主进程会直接写进剪贴板并打开截图编辑器，
 * 因此这里拿到 `true` 时补一句提示，告诉用户「图已经在你剪贴板里了」——
 * 编辑器可能开在另一块屏上，用户不一定第一时间看到它。
 */
function handleScrollCapture() {
  void bridge.screenshot
    .scrollCapture()
    .then((done) => {
      if (done) toast.show(t("agent.scrollCaptureDone"), "success");
    })
    .catch(() => undefined);
}

/**
 * 会话区右下角「划词翻译」按钮：与主进程 ⌥F 全局快捷键走**同一条链路**。
 *
 * 与 `handleScreenshotTranslate()` 一样，这里不自己取词，而是调 `screenshot:selection`
 * ——主进程会去读当前选区、决定权限引导、并把结果交给同一张卡片。
 *
 * ── 为什么这个按钮还要在界面上有个入口 ──────────────────────────────────
 * 划词翻译的主用法确实是在**别的应用**里按 ⌥F，按钮点不到那种场景。但两件事需要它：
 *   1. 发现性：用户不知道有 ⌥F 这个快捷键时，界面上得有个能看见的线索；
 *   2. 在自己应用里选中文字也能用：本应用的会话区、文档区都可以划词翻译，
 *      这时焦点在自己窗口里，点按钮比记快捷键更顺手。
 */
function handleSelectionTranslate() {
  void bridge.screenshot.translateSelection().catch(() => undefined);
}

/**
 * 「沉淀技术文档」：先确认当前会话有内容，再开弹窗选空间。
 * 会话 id / 标题由弹窗自己按 props 读取，不在开弹窗时冻结 ——
 * 弹窗打开期间用户仍可能切会话，冻结会沉淀错对象（这里用 computed 语义的实时值传递）。
 */
function openTechnicalDocModal() {
  if (!ensureCurrentConversationHasContent()) return;
  technicalDocModalOpen.value = true;
}

/**
 * 子会话的「沉淀技术文档」：沉淀对象是该子会话自己，不是主会话。
 *
 * 弹窗的 sessionId 需要指向子会话，主进程 `generateTechnicalDoc` 才能读到子会话消息；
 * 子会话消息存在主会话行的 child_sessions 里，因此这里只替换弹窗的目标 id / 标题，
 * 项目 id 仍沿用主会话所属项目（来源信息按「项目 - 子会话」记录）。
 * 弹窗打开时读取一次目标快照即可：子会话标题不会被并发改写，不像主会话会随回合变。
 */
function openChildTechnicalDocModal(tab: ProjectSideTab) {
  if (!currentSession.value || tab.type !== "side_chat" || !tab.sessionId) return;
  const session = sideChatDraft(tab.id).session;
  if (!hasConversationContent(session as AgentSession | null)) {
    toast.show("当前会话暂无内容", "info");
    return;
  }
  technicalDocTarget.value = {
    sessionId: tab.sessionId,
    title: projectSideChatDisplayTitle(tab),
  };
  technicalDocModalOpen.value = true;
}

function closeTechnicalDocModal() {
  technicalDocModalOpen.value = false;
  technicalDocTarget.value = null;
}

/**
 * 沉淀完成（文档已落库）后的跳转判定。
 *
 * 文档已经写好，但「马上把用户从 Ai-agent 拽到文档模块」会打断正在进行的模型任务
 * （切模块后 AgentPanel 被 v-if 卸载，常驻终端面板等随之中止），所以：
 *  - 全部项目都没有进行中的模型任务 → 沿用原逻辑，直接跳到文档模块并打开新文档；
 *  - 还有模型在跑 → 不跳转，只提示文档已沉淀，让用户在任务结束后自己切过去。
 *
 * 是否存在模型任务以**主进程**的运行时账本为准（agent:has-running-model-task）：
 * 渲染层的 pendingSessionIds 只反映本窗口加载过的会话，子会话 / 定时任务 / 其它窗口
 * 发起的回合可能不在其中，据此判定会漏。查询失败时保守处理（按「有任务」不跳转），
 * 宁可少跳一次，也不要在模型运行中把用户拽走。
 */
async function onTechnicalDocSaved(documentId: string) {
  const busy = await bridge.agent
    .hasRunningModelTask()
    .catch(() => true);
  if (busy) {
    toast.show(t("agent.techDocSavedNoJump"), "info", 6000);
    return;
  }
  requestOpenDocument(documentId);
}

async function translateText() {
  const text = translateInput.value.trim();
  if (!text || translateLoading.value) return;
  translateLoading.value = true;
  aiTranslateError.value = "";
  translateResult.value = "";
  translateCopied.value = false;
  try {
    const result = await bridge.agent.translateText(text);
    translateResult.value = result.text;
  } catch (e) {
    aiTranslateError.value = formatError(e);
  } finally {
    translateLoading.value = false;
  }
}

async function copyTranslateResult() {
  if (!translateResult.value) return;
  try {
    await navigator.clipboard.writeText(translateResult.value);
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = translateResult.value;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    } catch {
      // ignore
    }
  }
  translateCopied.value = true;
  window.setTimeout(() => {
    translateCopied.value = false;
  }, 1600);
}

async function translateChatTextSelection() {
  const text = chatTextSelection.value.text;
  if (!text || chatTextSelection.value.translating) return;
  chatTextSelection.value.translating = true;
  chatTextSelection.value.error = "";
  chatTextSelection.value.translation = "";
  chatTextSelection.value.translationProvider = "";
  chatTextSelection.value.translationCopied = false;
  try {
    const result = await bridge.agent.translateText(text);
    if (chatTextSelection.value.text !== text) return;
    chatTextSelection.value.translation = result.text;
    chatTextSelection.value.translationProvider = result.provider;
  } catch (e) {
    if (chatTextSelection.value.text === text)
      chatTextSelection.value.error = formatError(e);
  } finally {
    if (chatTextSelection.value.text === text)
      chatTextSelection.value.translating = false;
  }
}

async function copyChatTextTranslation() {
  const text = chatTextSelection.value.translation;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    } catch {
      // silent — visual feedback still shown below
    }
  }
  chatTextSelection.value.translationCopied = true;
  window.setTimeout(() => {
    chatTextSelection.value.translationCopied = false;
  }, 1600);
}

function addSelectionToMainChat() {
  const text = chatTextSelection.value.text;
  if (!text) return;
  if (isCliAgentMode.value) {
    cliInput.value = appendCliDraftText(
      cliInput.value,
      formatSelectedTextQuote(text),
    );
  } else {
    input.value = appendDraftText(input.value, formatSelectedTextQuote(text));
    cacheCurrentMainComposerDraft();
  }
  clearChatTextSelection();
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

function activeOrNewSideChatTab() {
  if (!currentSession.value) {
    toast.show(t("agent.selectSessionFirst"), "info");
    return null;
  }
  projectSidePanelOpen.value = true;
  const activeTab = activeProjectSideTab.value;
  if (activeTab?.type === "side_chat") return activeTab;
  const existingSideChat = projectSideTabs.value.find(
    (tab) => tab.type === "side_chat",
  );
  if (existingSideChat) {
    activateProjectSideTab(existingSideChat);
    return existingSideChat;
  }
  return addProjectSideTab("side_chat");
}

function addSelectionToSideChat() {
  const text = chatTextSelection.value.text;
  if (!text) return;
  const shouldDelay = !projectSidePanelOpen.value;
  projectSidePanelOpen.value = true;
  const run = () => addSelectionToSideChatDraft(text);
  if (shouldDelay) {
    emptyShow.value = false;
    window.setTimeout(() => {
      emptyShow.value = true;
      run();
    }, 240);
    return;
  }
  run();
}

function addSelectionToSideChatDraft(text: string) {
  const tab = activeOrNewSideChatTab();
  if (!tab) return;
  if (isCliAgentMode.value) {
    const draft = sideCliDraft(tab.id);
    draft.input = appendDraftText(draft.input, formatSelectedTextQuote(text));
  } else {
    const draft = sideChatDraft(tab.id);
    draft.input = appendDraftText(draft.input, formatSelectedTextQuote(text));
  }
  clearChatTextSelection();
  scrollActiveSideChatToBottom(tab.id);
}

function resolvePendingApproval(approved: boolean) {
  const approval = pendingApproval.value;
  if (!approval) return;
  bridge.agent.resolveApproval(approval.id, approved);
  pendingApprovalQueue.value = pendingApprovalQueue.value.filter(
    (item) => item.id !== approval.id,
  );
}

function handleTrustDepthChange(nextTrustDepth: AgentTrustDepth) {
  trustDepth.value = nextTrustDepth;
  if (currentSession.value) {
    void bridge.agent.setSessionTrustDepth(
      currentSession.value.id,
      nextTrustDepth,
    );
  }
}

function currentComposerTrustDepth(): AgentTrustDepth {
  const exposedTrustMode = composerRef.value?.trustMode;
  if (typeof exposedTrustMode === "string") return exposedTrustMode;
  return trustDepth.value;
}

function isSessionPending(sessionId: string | null | undefined) {
  return Boolean(sessionId && pendingSessionIds.value.includes(sessionId));
}

function markSessionPending(sessionId: string) {
  if (pendingSessionIds.value.includes(sessionId)) return;
  pendingSessionIds.value = [...pendingSessionIds.value, sessionId];
  // 该会话又开始新一轮：上一轮留下的「执行完成」提示已过期，先关掉，
  // 否则右上角会出现「明明还在跑却提示已完成」的错位。
  dismissSessionCompletedToast(sessionId);
  // 计时起点与 pending 同期建立：此刻起算，直到本轮结束（unmarkSessionPending）。
  // 放在这里而不是发送函数里，是为了让「发送 / 编辑重发 / 断电恢复」等所有
  // 进入进行中的入口自动共用同一个起点语义，不会漏掉某个入口。
  turnStartedAtBySession.value = {
    ...turnStartedAtBySession.value,
    [sessionId]: Date.now(),
  };
  // 新一轮从头开始：把上一轮留下的「已补充 / 已请求结束」结论态抹掉，
  // 否则这一轮状态条一出现就带着上一轮的绿底与「正在收尾」。
  clearTurnInjectionMarks(sessionId);
}

/** 清掉某一轮的「已补充 / 已请求结束」结论态；不存在时不动引用。 */
function clearTurnInjectionMarks(sessionId: string) {
  if (!(sessionId in turnSupplementedBySession.value) && !(sessionId in turnFinishingBySession.value)) {
    return;
  }
  if (sessionId in turnSupplementedBySession.value) {
    const next = { ...turnSupplementedBySession.value };
    delete next[sessionId];
    turnSupplementedBySession.value = next;
  }
  if (sessionId in turnFinishingBySession.value) {
    const next = { ...turnFinishingBySession.value };
    delete next[sessionId];
    turnFinishingBySession.value = next;
  }
}

function unmarkSessionPending(sessionId: string) {
  pendingSessionIds.value = pendingSessionIds.value.filter(
    (id) => id !== sessionId,
  );
  // 本轮已结束：清掉计时起点，避免下一轮沿用旧起点、也避免 Map 无界增长。
  clearTurnStartedAt(sessionId);
  // 同理清掉这一轮的干预结论态。
  clearTurnInjectionMarks(sessionId);
}

/** 删除某个会话的计时起点；不存在时不动引用（减少无谓的模板重算）。 */
function clearTurnStartedAt(sessionId: string) {
  if (!(sessionId in turnStartedAtBySession.value)) return;
  const next = { ...turnStartedAtBySession.value };
  delete next[sessionId];
  turnStartedAtBySession.value = next;
}

/**
 * 状态条上的「补充提示词」：把这段要求塞进**正在跑的这一轮**，不中断循环。
 *
 * 主进程把它放进本轮的投递箱，模型循环在下一次发起请求前取走并追加成一条
 * user 消息 —— 已经跑完的工具结果全部保留，用户也不必把需求重说一遍。
 *
 * `images` 是用户在这个面板里粘贴的截图，与那句话一起进同一条 user 消息
 * （主进程侧见 `TurnSupplement` / `buildUserSupplementContent`）。
 *
 * 返回「主进程是否受理」：回合可能刚好在这一刻结束（按钮还在屏幕上、循环已经收工），
 * 那种情况下内容不会被消费，界面要如实提示，而不是让用户以为模型看到了这句话。
 */
async function requestMainTurnSupplement(
  text: string,
  images?: MessageAttachment[],
): Promise<boolean> {
  const sessionId = currentSession.value?.id;
  if (!sessionId || (!text.trim() && !images?.length)) return false;
  try {
    const ack = await bridge.agent.injectTurnSupplement(sessionId, text, images);
    if (!ack?.queued) {
      toast.show(t("agent.turnSupplementNotRunning"), "info");
      return false;
    }
    turnSupplementedBySession.value = {
      ...turnSupplementedBySession.value,
      [sessionId]: true,
    };
    toast.show(t("agent.turnSupplementQueued"), "success");
    return true;
  } catch (e) {
    toast.show(formatError(e), "error");
    return false;
  }
}

/**
 * 状态条上的「立即结束」：让模型直接收尾给结论，不再继续工具循环。
 *
 * 与停止按钮（abortMessage）刻意不同：停止会作废整轮，用户拿不到任何结论；
 * 这里把收口指令交给模型，让它用一句话交代「做到哪、还差什么」，本轮正常结束。
 */
async function requestMainTurnFinish(): Promise<boolean> {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return false;
  try {
    const ack = await bridge.agent.requestFinishTurn(sessionId);
    if (!ack?.queued) {
      toast.show(t("agent.turnFinishNotRunning"), "info");
      return false;
    }
    turnFinishingBySession.value = {
      ...turnFinishingBySession.value,
      [sessionId]: true,
    };
    return true;
  } catch (e) {
    toast.show(formatError(e), "error");
    return false;
  }
}

function clearMainPendingUi(sessionId: string) {
  unmarkSessionPending(sessionId);
  if (currentSession.value?.id === sessionId) {
    currentRoundTokenUsage.value = undefined;
    turnFileChanges.value = [];
    mainSessionStream(sessionId).reset();
  }
}

function clearSideChatPendingUi(tabId: string) {
  const draft = sideChatDraft(tabId);
  draft.pending = false;
  // 本轮结束：清掉计时起点，避免下一轮沿用旧起点。
  draft.pendingStartedAt = 0;
  // 同理清掉这一轮的干预结论态。
  draft.pendingSupplemented = false;
  draft.pendingFinishing = false;
  draft.currentRoundTokenUsage = undefined;
  draft.turnFileChanges = [];
  const streamId = draft.session?.id ?? tabId;
  sideChatStream(streamId).reset();
  sideChatStream(tabId).reset();
}

/** 「某会话执行完成」右上角提示的业务 key 前缀（每个会话一条，定点关闭用） */
const SESSION_COMPLETED_TOAST_KEY_PREFIX = "session-run-completed:";

/**
 * 面板是否已卸载。
 *
 * 顶部 tab 切走会真实卸载 AgentPanel，但在飞行中的模型请求不会一起取消：
 * 它 resolve 之后仍会走到完成分支。此时若再往全局 toast 里塞一条「执行完成」，
 * 提示的点击动作会指向已销毁的面板（点了没反应）。所以完成提示要先看这个标记。
 */
let panelDisposed = false;

function sessionCompletedToastKey(sessionId: string) {
  return `${SESSION_COMPLETED_TOAST_KEY_PREFIX}${sessionId}`;
}

/**
 * 关闭某个会话的「执行完成」提示。
 *
 * 两个时机调它：
 *  - 用户已经在看这个会话了（切过去 / 点击提示进入）：提示的目的已达成；
 *  - 该会话又被删除 / 归档：指向一个不存在的会话没有意义。
 */
function dismissSessionCompletedToast(sessionId: string) {
  toast.dismissByKey(sessionCompletedToastKey(sessionId));
}

/**
 * 会话「需要你处理」的两种时刻：跑完了，或停在 ask-me 卡片上等你做决定。
 *
 * 两者共用同一套提示规则与同一个 toast key —— 同一会话同时只该有一条提示，
 * 后发生的覆盖先发生的（用户答完之后这一轮跑完，就把「等待确认」换成「执行完成」）。
 */
type SessionNoticeKind = "completed" | "awaiting-input";

/**
 * 会话「需要你处理」时的右上角提示。
 *
 * 两种时机都不看当前选中的是哪个会话：只要是某个会话跑完 / 停在提问上，就为它弹一条，
 * 用户正在看的那个会话也一样弹。
 *
 * 「执行完成」这样处理是为了：回复正文可能很长，用户此时滚在上面看历史，
 * 轮次真正结束时不一定就在最后一行，一条明确的提示比让用户自己发现更可靠。
 *
 * 「等待确认」（ask-me 卡片）同理：卡片在消息流里，用户可能已经滚到上面读历史、
 * 或正盯着输入框准备写别的东西，光靠卡片本身不足以让他注意到「模型停下来等你」。
 * 卡片底部状态条另有「请确定意图」的原地提示（见 WorkProcessStatus），两者互补。
 *
 * 每个需要处理的会话各自留一条，因此不能自动消失（duration = 0），只能：
 *  - 点整条提示 → 切到该会话（点击后提示关闭，见 ToastHost 的 handleToastClick）；
 *  - 点提示右侧的 × 手动关闭；
 *  - 用户自己从左侧切到该会话（见下面的 watch，切换后自动关掉它那条提示）。
 *
 * 同一会话连续跑多轮只会保留最新一条（key 相同会覆盖旧提示）。
 */
function showSessionNotice(
  sessionId: string,
  kind: SessionNoticeKind,
) {
  if (panelDisposed) return;
  // 不看当前选中的会话：两种时机都弹，见上方说明。
  const meta = sessions.value.find((session) => session.id === sessionId);
  // 会话列表里没有（例如别的项目尚未加载、或刚被后台创建）时用详情缓存的标题兜底，
  // 两者都拿不到就只提示「有会话需要处理」——提示本身仍然有价值。
  const title = meta
    ? translateSessionTitle(i18n, meta.title).trim()
    : (sessionCache.get(sessionId)?.title ?? "").trim();
  const message =
    kind === "awaiting-input"
      ? title
        ? t("agent.sessionAwaitingInput", { title })
        : t("agent.sessionAwaitingInputNoTitle")
      : title
        ? t("agent.sessionRunCompleted", { title })
        : t("agent.sessionRunCompletedNoTitle");
  toast.show(
    message,
    "success",
    // 常驻：不自动关闭，必须手动关闭或点击进入
    0,
    {
      key: sessionCompletedToastKey(sessionId),
      onClick: () => focusSessionFromCompletedToast(sessionId),
    },
  );
}

/** 会话执行完成后的右上角提示。 */
function notifySessionRunCompleted(sessionId: string) {
  showSessionNotice(sessionId, "completed");
}

/** ask-me 卡片弹出后的右上角提示：任务没跑完，等用户决策。 */
function notifySessionAwaitingInput(sessionId: string) {
  showSessionNotice(sessionId, "awaiting-input");
}

/**
 * 把 threadId 归一化成「可提示的主会话 id」；无法归属时返回空串。
 *
 * 只有主会话能在左侧列表里被选中并切过去，也才有标题可言。把子会话（侧栏/并行）
 * 的 threadId 直接拿来弹「点击进入会话」，点击会落到一个不存在于列表的目标上。
 * 因此先尝试沿 parentSessionId 上溯到主会话：模型在子会话里提问时，
 * 提示与跳转都指向它的父会话更符合直觉（用户回到那个会话就能看到卡片）。
 */
function noticeSessionIdForThread(threadId: string) {
  if (!threadId) return "";
  if (sessions.value.some((session) => session.id === threadId)) return threadId;
  if (sessionCache.has(threadId)) return threadId;
  return parentSessionIdForSidebarThread(threadId);
}

/**
 * 点击会话提示（「执行完成」/「等待你确认」）：进入目标会话。
 * 提示本身已在 ToastHost 里关闭，这里再 dismiss 一次是为了「点击别的会话那条」时
 * 也保持一致（重复调用是幂等的）。
 */
function focusSessionFromCompletedToast(sessionId: string) {
  dismissSessionCompletedToast(sessionId);
  /*
   * 这条提示现在对「当前正在看的会话」也会弹，所以点击时目标很可能就是当前会话：
   * 此时不需要切会话（selectSession 会重新拉一次详情，消息列表会闪一下），
   * 只要把视线带回底部 —— 用户想看的正是刚刚跑完的这条回复。
   */
  if (currentSession.value?.id === sessionId) {
    userScrolledUp.value = false;
    void scrollToBottom({ force: true });
    return;
  }
  // 左侧列表可能折叠着这个会话、或它已经滚出视野：先展开并滚过去，再切会话。
  projectSidebarRef.value?.revealSession(sessionId);
  requestSessionSwitch(sessionId);
}

function mainSessionStream(sessionId: string) {
  const existing = mainSessionStreams.get(sessionId);
  if (existing) return existing;
  const stream = useProcessStream();
  mainSessionStreams.set(sessionId, stream);
  return stream;
}

async function refreshTurnFileChanges() {
  const sessionId = currentSession.value?.id;
  if (!sessionId) {
    turnFileChanges.value = [];
    return;
  }
  try {
    turnFileChanges.value = await bridge.agent.getTurnFileChanges(sessionId);
  } catch {
    turnFileChanges.value = [];
  }
}

function isWorkProcessOpen(messageId: string) {
  return workProcessExpanded.value[messageId] ?? false;
}

function setWorkProcessOpen(messageId: string, open: boolean) {
  workProcessExpanded.value = {
    ...workProcessExpanded.value,
    [messageId]: open,
  };
}

function sessionsForProject(projectId: string) {
  return sessions.value
    .filter((s) => s.projectId === projectId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function loadProjects() {
  if (!isIpcAvailable()) return;
  const workspace = await bridge.agent.getWorkspace();
  projects.value = workspace.projects;
  projectGroups.value = workspace.groups ?? [];
  activeProjectId.value = workspace.activeProjectId ?? "";
}

function mergeSessionMetas(
  nextSessions: AgentSessionMeta[],
  projectId?: string,
) {
  const nextSessionIds = new Set(nextSessions.map((session) => session.id));
  const preservedSessions = projectId
    ? sessions.value.filter((session) => session.projectId !== projectId)
    : sessions.value.filter((session) => !nextSessionIds.has(session.id));
  sessions.value = [...preservedSessions, ...nextSessions];
  syncSessionTitlesFromMeta();
}

async function loadSessionsForProject(
  projectId: string,
  options: { force?: boolean } = {},
) {
  if (!isIpcAvailable() || !projectId) return;
  // 同一项目的请求串成队列，而不是并发去拉：
  // 既避免重复请求，也保证「在途请求 → 后续 force 请求」按调用顺序执行。
  // 这点对后台变更（例如定时任务新建会话）很关键：若在途那一轮是在变更前发出的，
  // 它的结果会漏掉新会话，后面排队的 force 请求一定能拿到最新列表。
  const previous = sessionLoadQueues.get(projectId) ?? Promise.resolve();
  const task = previous
    .catch(() => {
      // 上一轮失败不应阻断后续请求。
    })
    .then(async () => {
      if (!options.force && loadedSessionProjectIds.value.includes(projectId))
        return;
      sessionLoadingProjectIds.value = [
        ...sessionLoadingProjectIds.value.filter((id) => id !== projectId),
        projectId,
      ];
      try {
        const list = await bridge.agent.listSessions(projectId);
        mergeSessionMetas(list, projectId);
        if (!loadedSessionProjectIds.value.includes(projectId)) {
          loadedSessionProjectIds.value = [
            ...loadedSessionProjectIds.value,
            projectId,
          ];
        }
      } finally {
        sessionLoadingProjectIds.value = sessionLoadingProjectIds.value.filter(
          (id) => id !== projectId,
        );
      }
    });
  sessionLoadQueues.set(projectId, task);
  try {
    await task;
  } finally {
    if (sessionLoadQueues.get(projectId) === task)
      sessionLoadQueues.delete(projectId);
  }
}

async function ensureSessionsForProject(projectId: string) {
  if (!projectId || loadedSessionProjectIds.value.includes(projectId)) return;
  await loadSessionsForProject(projectId);
}

async function loadInitialSessions() {
  if (!isIpcAvailable()) return;
  if (!projects.value.length) {
    sessions.value = [];
    loadedSessionProjectIds.value = [];
    return;
  }

  const targetProjectId = activeProjectId.value || projects.value[0]?.id || "";
  if (!targetProjectId) return;
  await loadSessionsForProject(targetProjectId);
}

async function refreshSessionDetail(sessionId: string) {
  if (!isIpcAvailable() || !sessionId) return null;
  const refreshed = await bridge.agent.getSession(sessionId);
  if (!refreshed) return null;
  sessionCache.set(refreshed.id, structuredClone(toRaw(refreshed)));
  upsertSessionMetaFromDetail(refreshed);
  if (!loadedSessionProjectIds.value.includes(refreshed.projectId)) {
    loadedSessionProjectIds.value = [
      ...loadedSessionProjectIds.value,
      refreshed.projectId,
    ];
  }
  if (currentSession.value?.id === refreshed.id) {
    currentSession.value = refreshed;
  }
  return refreshed;
}

async function refreshMainSessionAfterTurnFailure(sessionId: string) {
  // 发送接口会先把真实 user message 写入磁盘，模型失败时还会追加错误 assistant。
  // 前端的乐观消息使用临时 ID，必须在失败后重新读取磁盘，否则下一次编辑会把临时 ID
  // 传给后端，后端无法确认它是最后一条 user message。
  try {
    await refreshSessionDetail(sessionId);
  } catch {
    // 保留原始模型错误；会话刷新失败不应覆盖用户真正需要看到的错误。
  }
}

function applyUpdatedProject(project?: WorkspaceProject) {
  if (!project) return;
  projects.value = projects.value.map((item) =>
    item.id === project.id ? project : item,
  );
}

function sessionDetailToMeta(session: AgentSession): AgentSessionMeta {
  return {
    id: session.id,
    projectId: session.projectId,
    modelId: session.modelId,
    title: session.title,
    description: session.description,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

function upsertSessionMetaFromDetail(session?: AgentSession | null) {
  if (!session) return;
  const nextMeta = sessionDetailToMeta(session);
  const index = sessions.value.findIndex((item) => item.id === session.id);
  if (index >= 0) {
    sessions.value = sessions.value.map((item) =>
      item.id === session.id ? { ...item, ...nextMeta } : item,
    );
  } else {
    sessions.value = [nextMeta, ...sessions.value];
  }
  syncSessionTitlesFromMeta();
}

function applyUpdatedSessionMeta(session?: AgentSession | AgentSessionMeta) {
  if (!session) return;
  const existing = sessions.value.find((item) => item.id === session.id);
  const nextMeta: AgentSessionMeta =
    "messageCount" in session
      ? session
      : existing
        ? {
            ...existing,
            title: session.title,
            description: session.description,
            updatedAt: session.updatedAt,
          }
        : sessionDetailToMeta(session);
  sessions.value = sessions.value.some((item) => item.id === session.id)
    ? sessions.value.map((item) =>
        item.id === session.id ? { ...item, ...nextMeta } : item,
      )
    : [nextMeta, ...sessions.value];
  const cached = sessionCache.get(session.id);
  if (cached) {
    sessionCache.set(session.id, {
      ...cloneSession(cached),
      title: session.title,
      titleLocked: true,
      description: session.description,
      updatedAt: session.updatedAt,
    });
  }
  const pendingSnapshot = sessionPendingSnapshots.get(session.id);
  if (pendingSnapshot) {
    sessionPendingSnapshots.set(session.id, {
      ...cloneSession(pendingSnapshot),
      title: session.title,
      titleLocked: true,
      description: session.description,
      updatedAt: session.updatedAt,
    });
  }
  if (currentSession.value?.id === session.id) {
    currentSession.value = {
      ...cloneSession(currentSession.value),
      title: session.title,
      titleLocked: true,
      description: session.description,
      updatedAt: session.updatedAt,
    };
  }
}

async function handleProjectsChanged(project?: WorkspaceProject) {
  applyUpdatedProject(project);
  await loadProjects();
  // 编辑项目弹窗里可以直接改变「项目目录是不是 Git 仓库」：点「配置git」升级成仓库，
  // 点「删除git配置」退回普通文件夹。这两种情况下 Git 分支 / 并行隔离等入口的开关
  // （currentProjectGitRepository）还停在旧值上，这里补一次探测，否则用户改完还要
  // 切换一次项目才能生效。探测本身很轻（一次 isGitRepository），因此只要变了的是
  // 当前项目就刷新，不做方向判断，改名 / 改描述同样走这条路径也不会多出可见开销。
  const projectId = contextProject.value?.id;
  if (project && projectId && project.id === projectId) {
    void checkCurrentProjectGitRepository(projectId);
    void handleLoadGitBranches();
  }
}

/** 分组增删改后重新拉取工作区（分组与项目归属均以磁盘数据为准）。 */
async function handleProjectGroupsChanged() {
  await loadProjects();
}

async function handleSessionsChanged(
  session?: AgentSession | AgentSessionMeta,
) {
  applyUpdatedSessionMeta(session);
  const projectId =
    session?.projectId ??
    currentSession.value?.projectId ??
    activeProjectId.value;
  if (projectId) {
    await loadSessionsForProject(projectId);
  }
}

async function handleSessionMoved(
  session: AgentSession,
  sourceProjectId: string,
  targetProjectId: string,
) {
  sessionCache.set(session.id, cloneSession(session));
  if (currentSession.value?.id === session.id) {
    currentSession.value = session;
    activeProjectId.value = targetProjectId;
    await bridge.agent.setActiveProject(targetProjectId);
    syncProjectSideTabsFromSession(session);
  }
  loadedSessionProjectIds.value = Array.from(
    new Set([
      ...loadedSessionProjectIds.value,
      sourceProjectId,
      targetProjectId,
    ]),
  );
  await Promise.all([
    loadSessionsForProject(sourceProjectId, { force: true }),
    loadSessionsForProject(targetProjectId, { force: true }),
  ]);
  toast.show("会话已移动到目标项目", "success");
}

function applySessionTitleMeta(
  session: AgentSession,
  meta: AgentSessionMeta,
): AgentSession {
  const rawSession = toRaw(session);
  if (
    rawSession.title === meta.title &&
    rawSession.updatedAt === meta.updatedAt &&
    rawSession.description === meta.description
  ) {
    return rawSession;
  }
  return {
    ...rawSession,
    title: meta.title,
    titleLocked: true,
    description: meta.description,
    updatedAt: meta.updatedAt,
  };
}

function sessionForDisplay(session: AgentSession): AgentSession {
  const rawSession = toRaw(session);
  return {
    ...rawSession,
    messages: [...rawSession.messages],
    childSessions: rawSession.childSessions
      ? [...rawSession.childSessions]
      : undefined,
  };
}

function cloneSession(session: AgentSession): AgentSession {
  return JSON.parse(JSON.stringify(toRaw(session))) as AgentSession;
}

function syncSessionTitlesFromMeta() {
  const metaById = new Map(
    sessions.value.map((session) => [session.id, session]),
  );

  for (const [sessionId, cachedSession] of sessionCache.entries()) {
    const meta = metaById.get(sessionId);
    if (meta)
      sessionCache.set(sessionId, applySessionTitleMeta(cachedSession, meta));
  }

  for (const [sessionId, snapshot] of sessionPendingSnapshots.entries()) {
    const meta = metaById.get(sessionId);
    if (meta)
      sessionPendingSnapshots.set(
        sessionId,
        applySessionTitleMeta(snapshot, meta),
      );
  }

  if (currentSession.value) {
    const meta = metaById.get(currentSession.value.id);
    if (meta)
      currentSession.value = applySessionTitleMeta(currentSession.value, meta);
  }
}

function openAddProject(groupId?: string) {
  if (!hasConfiguredModel.value) {
    toast.show(t("agent.addModelFirst"), "info");
    return;
  }
  addProjectError.value = "";
  newProjectName.value = "";
  newProjectRoot.value = "";
  newCloneUrl.value = "";
  newCloneTargetDir.value = "";
  newCloneTargetPath.value = "";
  cloneTargetConflict.value = false;
  addProjectTab.value = "local";
  addProjectBusy.value = false;
  pendingNewProjectGroupId.value = typeof groupId === "string" ? groupId : "";
  showAddProject.value = true;
}

function cancelAddProject() {
  // 克隆进行中不允许关闭弹窗，避免用户以为已取消而实际仍在写入磁盘。
  if (addProjectBusy.value) return;
  showAddProject.value = false;
  addProjectError.value = "";
  pendingNewProjectGroupId.value = "";
  newCloneUrl.value = "";
  newCloneTargetDir.value = "";
  newCloneTargetPath.value = "";
  cloneTargetConflict.value = false;
  addProjectTab.value = "local";
}

function defaultNewSessionTitle() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${month}${day}-新会话`;
}

async function pickProjectFolder() {
  addProjectError.value = "";
  try {
    const picked = await bridge.app.pickDirectory(newProjectRoot.value);
    if (!picked) return;
    newProjectRoot.value = picked;
    if (!newProjectName.value.trim()) {
      newProjectName.value = folderBaseName(picked);
    }
  } catch (e) {
    addProjectError.value = formatError(e);
  }
}

/** 克隆 tab：选择本机克隆目标目录（父目录） */
async function pickCloneTargetDir() {
  addProjectError.value = "";
  try {
    const picked = await bridge.app.pickDirectory(newCloneTargetDir.value);
    if (!picked) return;
    newCloneTargetDir.value = picked;
    // 上一级目录变了，之前自定义的最终文件夹不再适用，回到「父目录 + 仓库名」推导。
    newCloneTargetPath.value = "";
    if (!newProjectName.value.trim()) {
      newProjectName.value =
        repositoryNameFromUrl(newCloneUrl.value) || folderBaseName(picked);
    }
  } catch (e) {
    addProjectError.value = formatError(e);
  }
}

/** 当前克隆落点（含最后一级项目文件夹名），用作重新指定时的默认位置 */
function currentCloneTargetPath() {
  return resolveFinalTargetPath(
    newCloneTargetDir.value,
    newCloneTargetPath.value,
    repositoryNameFromUrl(newCloneUrl.value),
  );
}

/**
 * 克隆 tab：重新指定「项目最终的项目文件夹」。
 * 选中（或新建）的文件夹直接作为克隆落点，不再是上一级目录。
 */
async function pickCloneTargetPath() {
  addProjectError.value = "";
  try {
    const basePath =
      parentDirPath(currentCloneTargetPath()) || newCloneTargetDir.value;
    const picked = await bridge.app.pickDirectory(basePath);
    if (!picked) return;
    const pickedPath = normalizeDirPath(picked);
    newCloneTargetPath.value = pickedPath;
    // 上方「克隆目标路径」= 最终落点的上一级目录，跟着一起更新。
    const parent = parentDirPath(pickedPath);
    if (parent) newCloneTargetDir.value = parent;
  } catch (e) {
    addProjectError.value = formatError(e);
  }
}

/** 主进程抛出的「克隆目标目录已存在且非空」：需要让用户重新指定一个目标文件夹 */
function isCloneTargetConflictError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return unwrapErrorMessage(message).startsWith(
    AgentErrors.PROJECT_CLONE_TARGET_NOT_EMPTY,
  );
}

/** 克隆 tab：克隆远程仓库，克隆完成后自动追加到 agent 项目列表 */
async function confirmCloneProject() {
  if (addProjectBusy.value) return;
  addProjectError.value = "";
  addProjectBusy.value = true;
  try {
    // 重新指定过项目文件夹时以完整路径为准：最后一级文件夹名可与仓库名不同。
    // 只填了文件夹名（相对路径）时，按上方「克隆目标路径」补全成绝对路径。
    const explicitTargetPath = newCloneTargetPath.value.trim()
      ? currentCloneTargetPath()
      : undefined;
    const result = await bridge.agent.cloneProject({
      url: newCloneUrl.value,
      targetDir: newCloneTargetDir.value,
      targetPath: explicitTargetPath,
      name: newProjectName.value,
      groupId: pendingNewProjectGroupId.value || null,
    });
    pendingNewProjectGroupId.value = "";
    showAddProject.value = false;
    await loadProjects();
    await handleNewChat(result.project.id, defaultNewSessionTitle());
    // 与本地创建项目保持一致：克隆完成后静默初始化双知识图谱。
    void autoInitializeCodegraph(result.project.id);
  } catch (e) {
    addProjectError.value = formatError(e);
    // 目标已存在且非空：弹窗下方追加「重新指定目标项目文件夹」输入框，
    // 让用户直接换一个最终的项目文件夹，而不用退回去找上面的输入框。
    // 输入框的值由「当前最终落点」推导，天然预填成冲突时的完整路径，无需额外赋值。
    cloneTargetConflict.value = isCloneTargetConflictError(e);
  } finally {
    addProjectBusy.value = false;
  }
}

/**
 * 用户改动克隆目标（上一级目录或最终项目文件夹）后，旧的「已存在且非空」提示立即失效：
 * 那条提示针对的是上一个路径，改完之后不该继续挂着。
 * 但下方的「重新指定目标项目文件夹」输入框保留（否则用户一边输入、输入框一边消失），
 * 它只在下一次克隆成功后随弹窗一起关闭，或再次失败时继续留在原位。
 */
watch(
  [newCloneTargetDir, newCloneTargetPath],
  () => {
    if (!showAddProject.value || !cloneTargetConflict.value) return;
    addProjectError.value = "";
  },
);

async function confirmAddProject() {
  if (addProjectBusy.value) return;
  addProjectError.value = "";
  try {
    const name =
      newProjectName.value.trim() || folderBaseName(newProjectRoot.value);
    const project = await bridge.agent.createProject(
      name,
      newProjectRoot.value,
    );
    // 从分组标题的「+」进入时，把新建项目归属到该分组。
    const targetGroupId = pendingNewProjectGroupId.value;
    if (targetGroupId) {
      try {
        await bridge.agent.setProjectGroup(project.id, targetGroupId);
      } catch (error) {
        // 归属分组失败不影响项目创建结果，仅提示，避免用户以为项目没建出来。
        toast.show(formatError(error), "error");
      }
    }
    pendingNewProjectGroupId.value = "";
    showAddProject.value = false;
    await loadProjects();
    await handleNewChat(project.id, defaultNewSessionTitle());
    // 创建项目完成后默认自动初始化双知识图谱（与右上角“初始化双图谱”按钮逻辑一致）。
    // 后台静默执行，不再弹窗提醒用户。
    void autoInitializeCodegraph(project.id);
  } catch (e) {
    addProjectError.value = formatError(e);
  }
}

/**
 * 创建项目后默认自动初始化双知识图谱。
 * 与右上角“初始化双图谱”按钮（generateProjectCodegraph）逻辑保持一致；
 * 若项目已存在完整知识图谱，则跳过，不做干扰。
 */
async function autoInitializeCodegraph(projectId: string) {
  const project = projects.value.find((item) => item.id === projectId);
  if (!project?.rootPath || autoInitializingCodegraphProjects.has(projectId))
    return;
  autoInitializingCodegraphProjects.add(projectId);
  try {
    const status = await bridge.app.checkProjectCodegraph(project.rootPath);
    if (status.codegraph && status.codeReviewGraph) return;
    await bridge.app.generateProjectCodegraph(project.rootPath);
  } catch (error) {
    // 自动初始化失败时保持静默，避免在创建项目后立刻打扰用户；
    // 后续仍可通过右上角“初始化双图谱”按钮手动初始化。
    console.warn("自动初始化双知识图谱失败：", error);
  } finally {
    autoInitializingCodegraphProjects.delete(projectId);
  }
}

function randomWorktreeSuffix(length = 6) {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

function defaultWorktreeProjectName(sourceProjectName: string) {
  const baseName =
    sourceProjectName
      .trim()
      .replace(/([._-]?dev)$/i, "")
      .trim() || "worktree";
  return `${baseName}-${randomWorktreeSuffix(6)}`;
}

async function openWorktreeDialog(projectId: string) {
  const project = projects.value.find((item) => item.id === projectId);
  if (!project) return;
  worktreeSourceProjectId.value = projectId;
  worktreeProjectName.value = defaultWorktreeProjectName(project.name);
  worktreeProjectsRoot.value = "";
  worktreeCreateError.value = "";
  worktreeDialogOpen.value = true;
  try {
    worktreeProjectsRoot.value = await bridge.agent.getWorktreeProjectsRoot();
  } catch {
    worktreeProjectsRoot.value = "";
  }
}

function closeWorktreeDialog() {
  if (worktreeCreating.value) return;
  worktreeDialogOpen.value = false;
  worktreeSourceProjectId.value = "";
  worktreeProjectName.value = "";
  worktreeProjectsRoot.value = "";
  worktreeCreateError.value = "";
}

async function confirmCreateWorktreeProject() {
  if (worktreeCreating.value) return;
  const sourceProjectId = worktreeSourceProjectId.value;
  const name = worktreeProjectName.value.trim();
  if (!sourceProjectId || !name) {
    worktreeCreateError.value = "请输入项目名称";
    return;
  }
  worktreeCreating.value = true;
  worktreeCreateError.value = "";
  try {
    const project = await bridge.agent.createWorktreeProject(
      sourceProjectId,
      name,
    );
    worktreeDialogOpen.value = false;
    await loadProjects();
    await handleNewChat(project.id);
    toast.show(`工作树项目「${project.name}」已创建`, "success");
  } catch (e) {
    worktreeCreateError.value = formatError(e);
  } finally {
    worktreeCreating.value = false;
  }
}

function handleWorktreeDialogKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    closeWorktreeDialog();
  }
}

function requestDeleteProject(id: string, event: Event) {
  event.stopPropagation();
  // 项目维度：只有该项目自身存在进行中的 session 才拦截，其它项目隔离。
  if (isProjectBusy(id) || !canDeleteProject.value) return;
  pendingDeleteProjectId.value = id;
}

function cancelDeleteProject() {
  pendingDeleteProjectId.value = null;
}

async function confirmDeleteProject() {
  const id = pendingDeleteProjectId.value;
  if (!id) return;
  pendingDeleteProjectId.value = null;
  try {
    const nextActive = await bridge.agent.deleteProject(id);
    const pendingProjectSessionIds = pendingSessionIds.value.filter(
      (sessionId) => {
        const cachedSession = sessionCache.get(sessionId);
        const meta = sessions.value.find((session) => session.id === sessionId);
        return cachedSession?.projectId === id || meta?.projectId === id;
      },
    );
    for (const sessionId of pendingProjectSessionIds) {
      await bridge.agent.abortMessage(sessionId);
      // 会话已在 pending 列表中，unmarkSessionPending 会一并清掉它的计时起点；
      // 项目删除后这些会话不再存在，起点也无从复用。
      unmarkSessionPending(sessionId);
    }
    if (currentSession.value?.projectId === id) {
      currentSession.value = null;
      pendingDeleteProjectSideTabId.value = null;
      syncProjectSideTabsFromSession(null);
    }
    removeProjectSideCachesForProject(id);
    removeMainComposerDraftsForProject(id);
    loadedSessionProjectIds.value = loadedSessionProjectIds.value.filter(
      (projectId) => projectId !== id,
    );
    for (const [sessionId, cachedSession] of sessionCache.entries()) {
      if (cachedSession.projectId === id) sessionCache.delete(sessionId);
    }
    await loadProjects();
    activeProjectId.value = nextActive?.id ?? "";
    await loadSessionsForProject(nextActive?.id ?? id);
    if (nextActive) {
      const remaining = sessionsForProject(nextActive.id);
      if (remaining.length > 0) {
        await selectSession(remaining[0].id);
      }
    }
  } catch (e) {
    error.value = formatError(e);
  }
}

// 当前项目生效的 Skill：全局启用 + 项目已启用（全局去重）。
const slashSkills = computed<SlashSkillItem[]>(() => {
  const globalEnabled = new Set(config.value.enabledSkillIds ?? []);
  const projectEnabled = new Set(contextProject.value?.enabledSkillIds ?? []);
  const items: SlashSkillItem[] = [];

  for (const skill of slashProjectSkills.value) {
    if (!projectEnabled.has(skill.id)) continue;
    items.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      scope: "project",
    });
  }
  for (const skill of slashGlobalSkills.value) {
    if (!globalEnabled.has(skill.id)) continue;
    if (projectEnabled.has(skill.id)) continue;
    items.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      scope: "global",
    });
  }
  return items;
});

// 当前项目生效的 MCP：全局 + 项目（均需非禁用）。
const slashMcpServers = computed<SlashMcpItem[]>(() => {
  const items: SlashMcpItem[] = [];
  for (const server of slashGlobalMcpServers.value) {
    if (server.disabled) continue;
    items.push({
      id: server.id,
      name: server.name,
      type: server.type,
      commandLabel: server.commandLabel,
      toolCount: server.toolCount,
    });
  }
  for (const server of slashProjectMcpServers.value) {
    if (server.disabled) continue;
    items.push({
      id: server.id,
      name: server.name,
      type: server.type,
      commandLabel: server.commandLabel,
      toolCount: server.toolCount,
    });
  }
  return items;
});

// Slash 文件选择器的工作区根路径。
const slashWorkspaceRoot = computed(() => contextProject.value?.rootPath ?? "");

async function loadSlashSkillMcpData() {
  if (!isIpcAvailable()) return;
  try {
    const [globalSkills, projectSkills, globalMcp, projectMcp] =
      await Promise.all([
        bridge.agent.listSkills(),
        contextProject.value
          ? bridge.agent.listProjectSkills(contextProject.value.id)
          : Promise.resolve([]),
        bridge.agent.listMcpServers(),
        contextProject.value
          ? bridge.agent.listProjectMcpServers(contextProject.value.id)
          : Promise.resolve([]),
      ]);
    slashGlobalSkills.value = globalSkills;
    slashProjectSkills.value = projectSkills;
    slashGlobalMcpServers.value = globalMcp;
    slashProjectMcpServers.value = projectMcp;
  } catch {
    // 加载失败静默处理，slash 菜单仍可显示文件 / Git。
  }
}

async function loadConfig() {
  if (!isIpcAvailable()) return;
  config.value = await bridge.agent.getConfig();
  void loadSlashSkillMcpData();
}

async function handleSwitchModel(modelId: string) {
  if (isCurrentSessionPending.value || modelId === activeModel.value?.id) {
    return;
  }
  if (!currentSession.value) return;

  try {
    currentSession.value = await bridge.agent.setSessionModel(
      currentSession.value.id,
      modelId,
    );
    await ensureSessionsForProject(currentSession.value.projectId);
  } catch (e) {
    error.value = formatError(e);
  }
}

async function handleReasoningEffortChange(effort: ModelReasoningEffort) {
  const model = activeModel.value;
  if (!model || isCurrentSessionPending.value) return;

  const next = normalizeSettingsDraft(cloneConfig(config.value));
  const target = next.models.find((item) => item.id === model.id);
  if (!target || target.reasoningEffort === effort) return;

  target.reasoningEffort = effort;
  try {
    await bridge.agent.saveConfig(next);
    config.value = await bridge.agent.getConfig();
  } catch (e) {
    error.value = formatError(e);
  }
}

function cloneConfig(value: AgentConfig): AgentConfig {
  return JSON.parse(JSON.stringify(value)) as AgentConfig;
}

function normalizeSettingsDraft(value: AgentConfig): AgentConfig {
  const draft = cloneConfig(value);
  draft.models = draft.models.map((model) => ({
    ...model,
    contextLength:
      model.contextLength && model.contextLength > 0
        ? Math.round(model.contextLength)
        : DEFAULT_MODEL_CONTEXT_LENGTH,
  }));
  draft.globalPrompt = draft.globalPrompt?.trim() ?? "";
  if (!draft.models.length) {
    draft.activeModelId = "";
    return draft;
  }
  if (!draft.models.some((m) => m.id === draft.activeModelId)) {
    draft.activeModelId = draft.models[0].id;
  }
  return draft;
}

function cloneProjectSideTab(tab: ProjectSideTab): ProjectSideTab {
  return { ...tab };
}

function cacheCurrentSessionSnapshot() {
  const session = currentSession.value;
  if (!session) return;
  // The outgoing session is no longer mutated through the main view. Keep its raw
  // snapshot and create a shallow display copy when it is selected again.
  sessionCache.set(session.id, toRaw(session));
}

function cacheCurrentProjectSideTabsState() {
  const sessionId = projectSideTabsSessionId.value;
  if (!sessionId) return;
  const session =
    currentSession.value?.id === sessionId
      ? currentSession.value
      : (sessionCache.get(sessionId) ?? null);
  const projectId =
    session?.projectId ??
    projectSideSessionCaches.value[sessionId]?.projectId ??
    "";
  const rootPath =
    projects.value.find((project) => project.id === projectId)?.rootPath ??
    projectSideSessionCaches.value[sessionId]?.rootPath ??
    contextProject.value?.rootPath ??
    "";
  projectSideSessionCaches.value = {
    ...projectSideSessionCaches.value,
    [sessionId]: {
      projectId,
      rootPath,
      tabs: projectSideTabs.value.map(cloneProjectSideTab),
      activeTabId: activeProjectSideTabId.value,
    },
  };
}

function removeProjectSideSessionCache(sessionId: string) {
  const removed = projectSideSessionCaches.value[sessionId];
  for (const tab of removed?.tabs ?? []) {
    if (tab.type === "browser") {
      delete browserWebviewEls.value[tab.id];
      const { [tab.id]: _browserLogs, ...nextLogs } = browserConsoleLogs.value;
      browserConsoleLogs.value = nextLogs;
      continue;
    }
    if (tab.type !== "side_chat") continue;
    delete sideChatDrafts.value[tab.id];
    delete sideCliDrafts.value[tab.id];
    delete sideCliPanelRefs.value[tab.id];
    sideChatStreams.delete(tab.id);
  }
  const { [sessionId]: _removed, ...rest } = projectSideSessionCaches.value;
  projectSideSessionCaches.value = rest;
}

function removeProjectSideCachesForProject(projectId: string) {
  // 项目被删除：一并卸载该项目下所有主会话 CLI 常驻面板（面板卸载会回收对应 PTY）。
  for (const sessionId of mountedMainCliSessionIds.value.slice()) {
    const cachedProjectId =
      sessionCache.get(sessionId)?.projectId ??
      sessions.value.find((session) => session.id === sessionId)?.projectId ??
      "";
    if (cachedProjectId === projectId) releaseMainCliPanel(sessionId);
  }
  projectSideSessionCaches.value = Object.fromEntries(
    Object.entries(projectSideSessionCaches.value).filter(
      ([, cache]) => cache.projectId !== projectId,
    ),
  );
}

function cacheCurrentMainComposerDraft() {
  if (restoringMainComposerDraft) return;
  const sessionId = currentSession.value?.id;
  if (!sessionId) return;
  mainComposerDrafts.value = {
    ...mainComposerDrafts.value,
    [sessionId]: {
      input: input.value,
      pendingAttachments: [...pendingAttachments.value],
      composerHeight: composerHeight.value,
    },
  };
}

function restoreMainComposerDraft(
  sessionId: string,
  options: { fallbackHeight?: number } = {},
) {
  const draft = mainComposerDrafts.value[sessionId];
  restoringMainComposerDraft = true;
  input.value = draft?.input ?? "";
  pendingAttachments.value = draft ? [...draft.pendingAttachments] : [];
  composerHeight.value = clampComposerHeight(
    draft?.composerHeight ??
      options.fallbackHeight ??
      mainComposerDefaultHeight.value,
  );
  restoringMainComposerDraft = false;
  void nextTick(() => composerRef.value?.syncComposerHeight());
}

function clearMainComposerDraft(sessionId: string, revoke = true) {
  const draft = mainComposerDrafts.value[sessionId];
  if (draft && revoke) revokeAttachmentPreviews(draft.pendingAttachments);
  const { [sessionId]: _removed, ...rest } = mainComposerDrafts.value;
  mainComposerDrafts.value = rest;
}

function removeMainComposerDraftsForProject(projectId: string) {
  const sessionIds = new Set(
    [...sessionCache.entries()]
      .filter(([, session]) => session.projectId === projectId)
      .map(([sessionId]) => sessionId),
  );
  for (const session of sessions.value) {
    if (session.projectId === projectId) sessionIds.add(session.id);
  }
  for (const sessionId of sessionIds) {
    clearMainComposerDraft(sessionId);
  }
}

async function selectSession(id: string) {
  const selectionVersion = ++sessionSelectionVersion;
  const meta = sessions.value.find((s) => s.id === id);
  userScrolledUp.value = false;
  cacheCurrentMainComposerDraft();
  cacheCurrentSessionSnapshot();
  cacheCurrentProjectSideTabsState();

  if (meta) {
    await ensureSessionsForProject(meta.projectId);
  }
  if (selectionVersion !== sessionSelectionVersion) return;

  const refreshedMeta = sessions.value.find((s) => s.id === id) ?? meta;
  mainSessionDetailLoading.value = true;
  try {
    const cachedSession = isSessionPending(id)
      ? sessionPendingSnapshots.get(id)
      : sessionCache.get(id);
    const session = cachedSession
      ? sessionForDisplay(cachedSession)
      : await bridge.agent.getSession(id);
    if (selectionVersion !== sessionSelectionVersion) return;

    const syncedSession =
      session && refreshedMeta
        ? applySessionTitleMeta(session, refreshedMeta)
        : session;

    upsertSessionMetaFromDetail(syncedSession);
    currentRoundTokenUsage.value = undefined;
    currentSession.value = syncedSession;
    if (syncedSession) sessionCache.set(syncedSession.id, toRaw(syncedSession));
    // 主会话 CLI 常驻面板：仅在 CLI 模式下按需挂载目标会话（默认模式不涉及终端，不创建面板）。
    if (isCliAgentMode.value && syncedSession) {
      const targetProjectRootPath =
        projects.value.find((project) => project.id === syncedSession.projectId)
          ?.rootPath ?? "";
      ensureMainCliPanelMounted(syncedSession.id, targetProjectRootPath);
    }
    restoreMainComposerDraft(id);
    syncProjectSideTabsFromSession(syncedSession);
    const activeSideTab = activeProjectSideTab.value;
    if (projectSidePanelOpen.value && activeSideTab?.type === "side_chat") {
      scrollActiveSideChatToBottomAfterRender(activeSideTab.id);
    }
    if (isSessionPending(id)) {
      void refreshTurnFileChanges();
    } else {
      turnFileChanges.value = [];
    }
    if (refreshedMeta && refreshedMeta.projectId !== activeProjectId.value) {
      activeProjectId.value = refreshedMeta.projectId;
      void bridge.agent.setActiveProject(refreshedMeta.projectId);
    }
  } finally {
    if (selectionVersion === sessionSelectionVersion) {
      mainSessionDetailLoading.value = false;
    }
  }
}

async function handleNewChat(projectId?: string, title?: string) {
  error.value = "";
  cacheCurrentMainComposerDraft();
  const targetProjectId = projectId ?? activeProjectId.value;
  if (!targetProjectId) return;
  if (targetProjectId !== activeProjectId.value) {
    activeProjectId.value = targetProjectId;
    await bridge.agent.setActiveProject(targetProjectId);
  }
  const session = await bridge.agent.createSession(
    targetProjectId,
    title ?? defaultNewSessionTitle(),
  );
  sessionCache.set(session.id, structuredClone(toRaw(session)));
  // createSession 已返回完整会话，立即将元数据写入左侧列表。
  // 已加载项目再次调用 loadSessionsForProject 会被缓存短路，不能依赖它显示新会话。
  upsertSessionMetaFromDetail(session);
  // 如果项目此前尚未加载，再补齐它的历史会话；新会话已经乐观插入，不必等待列表请求才显示。
  if (!loadedSessionProjectIds.value.includes(targetProjectId)) {
    await loadSessionsForProject(targetProjectId);
  }
  currentRoundTokenUsage.value = undefined;
  currentSession.value = session;
  // 主会话 CLI 常驻面板：新建会话时按需挂载（CLI 模式下切换/新建都各自有独立终端面板）。
  if (isCliAgentMode.value) {
    ensureMainCliPanelMounted(session.id, contextProject.value?.rootPath ?? "");
  }
  restoreMainComposerDraft(session.id, {
    fallbackHeight: COMPOSER_HEIGHT_DEFAULT,
  });
  syncProjectSideTabsFromSession(session);
}

function nextContextLimitSessionTitle() {
  const baseTitle =
    contextSessionTitle.value.trim() ||
    currentSession.value?.title?.trim() ||
    "新会话";
  const escapedBase = baseTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionPattern = new RegExp(`^${escapedBase}_v(\\d+)$`);
  let maxVersion = 0;
  for (const session of sessions.value) {
    if (session.projectId !== currentSession.value?.projectId) continue;
    const translatedTitle = translateSessionTitle(i18n, session.title);
    const match = translatedTitle.match(versionPattern);
    if (match) maxVersion = Math.max(maxVersion, Number(match[1]));
  }
  return `${baseTitle}_v${maxVersion + 1}`;
}

function restoreContextLimitComposerDraft() {
  const draft = contextLimitComposerDraft.value;
  if (!draft) return;
  input.value = draft.input;
  revokeAttachmentPreviews(pendingAttachments.value);
  pendingAttachments.value = [...draft.pendingAttachments];
  composerHeight.value = clampComposerHeight(draft.composerHeight);
  editingMainMessageId.value = draft.editingMessageId;
  cacheCurrentMainComposerDraft();
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

function restoreContextLimitSideComposerDraft() {
  const draft = contextLimitSideComposerDraft.value;
  if (!draft) return;
  const sideDraft = sideChatDraft(draft.tabId);
  sideDraft.input = draft.input;
  revokeAttachmentPreviews(sideDraft.pendingAttachments);
  sideDraft.pendingAttachments = [...draft.pendingAttachments];
  sideDraft.composerHeight = clampSideChatComposerHeight(
    draft.tabId,
    draft.composerHeight,
  );
  sideDraft.editingMessageId = draft.editingMessageId;
}

function resetContextLimitConfirmState() {
  contextLimitConfirmOpen.value = false;
  contextLimitPendingAction.value = null;
  contextLimitScope.value = "main";
  contextLimitComposerDraft.value = null;
  contextLimitSideComposerDraft.value = null;
}

function closeContextLimitConfirm() {
  if (contextLimitScope.value === "side") {
    restoreContextLimitSideComposerDraft();
  } else {
    restoreContextLimitComposerDraft();
  }
  resetContextLimitConfirmState();
}

async function openContextLimitNewSession() {
  if (!currentSession.value) return;
  if (contextLimitScope.value === "side") {
    const tab = addProjectSideTab("side_chat");
    resetContextLimitConfirmState();
    if (tab) {
      projectSidePanelOpen.value = true;
      activateProjectSideTab(tab);
    }
    return;
  }
  const projectId = currentSession.value.projectId;
  const title = nextContextLimitSessionTitle();
  resetContextLimitConfirmState();
  await handleNewChat(projectId, title);
}

async function continueContextLimitPendingAction() {
  const action = contextLimitPendingAction.value;
  resetContextLimitConfirmState();
  await action?.();
}

function runWithContextLimitWarning(action: () => Promise<void>) {
  if (currentContextUsagePercent.value >= CONTEXT_LIMIT_WARNING_PERCENT) {
    contextLimitScope.value = "main";
    contextLimitPendingAction.value = action;
    contextLimitComposerDraft.value = {
      input: input.value,
      pendingAttachments: [...pendingAttachments.value],
      composerHeight: composerHeight.value,
      editingMessageId: editingMainMessageId.value,
    };
    contextLimitSideComposerDraft.value = null;
    contextLimitConfirmOpen.value = true;
    return;
  }
  void action();
}

function runSideChatWithContextLimitWarning(
  tabId: string,
  action: () => Promise<void>,
) {
  if (sideChatContextUsagePercent(tabId) >= CONTEXT_LIMIT_WARNING_PERCENT) {
    const draft = sideChatDraft(tabId);
    contextLimitScope.value = "side";
    contextLimitPendingAction.value = action;
    contextLimitComposerDraft.value = null;
    contextLimitSideComposerDraft.value = {
      tabId,
      input: draft.input,
      pendingAttachments: [...draft.pendingAttachments],
      composerHeight: draft.composerHeight,
      editingMessageId: draft.editingMessageId,
    };
    contextLimitConfirmOpen.value = true;
    return;
  }
  void action();
}

function requestDeleteCurrentSessionMessage(message: ChatMessage) {
  const session = currentSession.value;
  if (!session || isSessionPending(session.id)) return;
  pendingDeleteMessage.value = {
    scope: "main",
    sessionId: session.id,
    messageId: message.id,
    role: message.role,
  };
}

function requestDeleteSideChatMessage(
  tab: ProjectSideTab,
  message: ChatMessage,
) {
  const parentSession = currentSession.value;
  const draft = sideChatDraft(tab.id);
  const childSessionId = tab.sessionId ?? draft.session?.id;
  if (!parentSession || !childSessionId || draft.pending) return;
  pendingDeleteMessage.value = {
    scope: "child",
    sessionId: parentSession.id,
    childSessionId,
    tabId: tab.id,
    messageId: message.id,
    role: message.role,
  };
}

function requestDeleteParallelSideChatMessage(message: ChatMessage) {
  const projectId = contextProject.value?.id;
  const selected = selectedParallelRequirement.value;
  const tab = selectedParallelSideChatTab.value;
  if (
    !projectId ||
    !selected ||
    !tab ||
    sideChatDraft(tab.id).pending ||
    isParallelRequirementQueueRunning.value
  )
    return;
  pendingDeleteMessage.value = {
    scope: "parallel",
    projectId,
    requirementId: selected.item.id,
    tabId: tab.id,
    messageId: message.id,
    role: message.role,
  };
}

function cancelDeleteCurrentSessionMessage() {
  pendingDeleteMessage.value = null;
}

function clearDeletedSideChatMessageState(tabId: string, messageId: string) {
  const draft = sideChatDraft(tabId);
  delete workProcessExpanded.value[messageId];
  if (draft.editingMessageId === messageId) {
    draft.editingMessageId = null;
    draft.editingAttachmentIds = [];
    draft.input = "";
    revokeAttachmentPreviews(draft.pendingAttachments);
    draft.pendingAttachments = [];
  }
  clearChatTextSelection();
}

async function confirmDeleteCurrentSessionMessage() {
  const pending = pendingDeleteMessage.value;
  if (!pending) return;
  if (pending.scope === "main" && isSessionPending(pending.sessionId)) return;
  if (pending.scope !== "main" && sideChatDraft(pending.tabId).pending) return;
  if (pending.scope === "parallel" && isParallelRequirementQueueRunning.value)
    return;
  pendingDeleteMessage.value = null;
  try {
    if (pending.scope === "main") {
      const updated = await bridge.agent.deleteMessage(
        pending.sessionId,
        pending.messageId,
      );
      sessionCache.set(updated.id, cloneSession(updated));
      upsertSessionMetaFromDetail(updated);
      if (currentSession.value?.id === updated.id)
        currentSession.value = updated;
      delete workProcessExpanded.value[pending.messageId];
      if (editingMainMessageId.value === pending.messageId) {
        editingMainMessageId.value = null;
        editingMainAttachmentIds.value = [];
        input.value = "";
        revokeAttachmentPreviews(pendingAttachments.value);
        pendingAttachments.value = [];
        cacheCurrentMainComposerDraft();
      }
      clearChatTextSelection();
    } else if (pending.scope === "child") {
      const updated = await bridge.agent.deleteChildSessionMessage(
        pending.sessionId,
        pending.childSessionId,
        pending.messageId,
      );
      sideChatDraft(pending.tabId).session = updated;
      updateCachedParentChildSession(pending.sessionId, updated);
      clearDeletedSideChatMessageState(pending.tabId, pending.messageId);
    } else {
      const updated = await bridge.agent.deleteParallelRequirementMessage(
        pending.projectId,
        pending.requirementId,
        pending.messageId,
      );
      sideChatDraft(pending.tabId).session = updated;
      await persistParallelRequirementChildSession(
        pending.requirementId,
        updated,
      );
      clearDeletedSideChatMessageState(pending.tabId, pending.messageId);
    }
    toast.show(t("agent.messageDeleted"), "success");
  } catch (e) {
    const messageText = formatError(e);
    if (pending.scope === "main") {
      setMainError(messageText);
      scheduleMainErrorAutoClose(messageText);
    } else {
      setSideChatError(pending.tabId, messageText);
    }
  }
}

function requestDeleteSession(id: string, event?: Event) {
  event?.stopPropagation();
  // 删除只受「该会话自身是否进行中」约束（与左侧删除按钮 disabled 同源）：
  // 其它会话正在生成时不应阻止删除本会话。
  if (sidebarPendingSessionIds.value.includes(id)) return;
  pendingDeleteSessionId.value = id;
}

function cancelDeleteSession() {
  pendingDeleteSessionId.value = null;
}

function requestClearSessionHistory() {
  // 与按钮 disabled 同源：只拦「当前会话自身正在生成」。
  // 同项目其它会话、或本会话下的子会话正在跑时不拦截 —— 清空只作用于当前会话，
  // 主进程 clearSessionMessages 也按该 sessionId 单独校验。
  if (isCurrentSessionPending.value) return;
  if (!currentSession.value) return;
  pendingClearSessionHistory.value = true;
}

function cancelClearSessionHistory() {
  pendingClearSessionHistory.value = false;
}

async function confirmClearSessionHistory() {
  if (!pendingClearSessionHistory.value) return;
  pendingClearSessionHistory.value = false;
  const session = currentSession.value;
  if (!session || isSessionPending(session.id)) return;
  try {
    const updated = await bridge.agent.clearSessionMessages(session.id);
    sessionCache.set(updated.id, cloneSession(updated));
    upsertSessionMetaFromDetail(updated);
    if (currentSession.value?.id === updated.id) currentSession.value = updated;
    // 清空消息后清理所有编辑器/作品集/搜索引用/草稿状态
    editingMainMessageId.value = null;
    editingMainAttachmentIds.value = [];
    input.value = "";
    revokeAttachmentPreviews(pendingAttachments.value);
    pendingAttachments.value = [];
    clearMainComposerDraft(session.id);
    workProcessExpanded.value = {};
    clearChatTextSelection();
    toast.show(t("agent.clearSessionHistorySuccess"), "success");
  } catch (e) {
    error.value = formatError(e);
    toast.show(formatError(e), "error");
  }
}

async function confirmDeleteSession() {
  const id = pendingDeleteSessionId.value;
  if (!id) return;
  pendingDeleteSessionId.value = null;
  // 确认框弹出期间该会话可能又开始了新的回合：此时只拦下本会话的删除，不影响其它会话。
  if (sidebarPendingSessionIds.value.includes(id)) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  const deletingCurrentSession = currentSession.value?.id === id;
  const currentProjectId =
    currentSession.value?.projectId ??
    sessions.value.find((session) => session.id === id)?.projectId ??
    "";

  try {
    await bridge.agent.deleteSession(id);
    sessionCache.delete(id);
    // 会话已删除：它右上角那条「执行完成」提示指向的对象不存在了，一并关掉。
    dismissSessionCompletedToast(id);
    clearMainComposerDraft(id);
    // 会话已删除：卸载其常驻主会话 CLI 面板（面板卸载会关闭对应 PTY，避免孤儿进程）。
    releaseMainCliPanel(id);
    sessions.value = sessions.value.filter((session) => session.id !== id);

    // 只清理被删除的当前会话侧栏缓存。
    // 删除其它主 session 时不能改动 projectSideSessionCaches，否则右侧已挂载的子会话/终端面板
    // 可能因缓存列表重算而被卸载重建，导致终端滚屏与进程状态丢失。
    if (deletingCurrentSession) {
      removeProjectSideSessionCache(id);
      pendingDeleteProjectSideTabId.value = null;
      syncProjectSideTabsFromSession(null);

      const nextSession = currentProjectId
        ? sessionsForProject(currentProjectId)[0]
        : sessions.value[0];
      if (nextSession) {
        await selectSession(nextSession.id);
      } else {
        currentSession.value = null;
      }
    }
  } catch (e) {
    error.value = formatError(e);
  }
}

async function archiveMainSession(id: string, event?: Event) {
  event?.stopPropagation();
  // 归档只受「该会话自身是否进行中」约束（与左侧图标 disabled 状态同源）：
  // 其它会话正在生成不应阻止本会话归档。
  if (sidebarPendingSessionIds.value.includes(id)) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  try {
    await bridge.agent.archiveSession(id);
    sessionCache.delete(id);
    // 会话已归档：它右上角那条「执行完成」提示指向的对象已不在列表中，一并关掉。
    dismissSessionCompletedToast(id);
    clearMainComposerDraft(id);
    removeProjectSideSessionCache(id);
    // 会话已归档：卸载其常驻主会话 CLI 面板，避免归档会话继续占用终端进程。
    releaseMainCliPanel(id);
    // 主会话归档会同时归档所有未归档子会话，详情缓存中的子会话元数据也必须失效。
    archivedSessionDetailCache.clear();
    sessions.value = sessions.value.filter((session) => session.id !== id);
    if (currentSession.value?.id === id) {
      currentSession.value = null;
      pendingDeleteProjectSideTabId.value = null;
      syncProjectSideTabsFromSession(null);
      const targetProjectId = activeProjectId.value;
      const nextSession = targetProjectId
        ? sessionsForProject(targetProjectId)[0]
        : sessions.value[0];
      if (nextSession) await selectSession(nextSession.id);
    }
    toast.show(t("agent.sessionArchived"), "success");
  } catch (e) {
    error.value = formatError(e);
  }
}

async function refreshProjectSideChildSession(tab: ProjectSideTab) {
  if (!currentSession.value || tab.type !== "side_chat" || !tab.sessionId)
    return;
  const draft = sideChatDraft(tab.id);
  if (draft.pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  try {
    const refreshed = await bridge.agent.getSession(currentSession.value.id);
    if (!refreshed) return;
    currentSession.value = refreshed;
    sessionCache.set(refreshed.id, cloneSession(refreshed));
    syncProjectSideTabsFromSession(refreshed);
    const childSession =
      refreshed.childSessions?.find((item) => item.id === tab.sessionId) ??
      null;
    if (childSession) {
      draft.session = childSession;
      draft.currentRoundTokenUsage = undefined;
      updateCachedParentChildSession(refreshed.id, childSession);
    }
    upsertSessionMetaFromDetail(refreshed);
    scrollActiveSideChatToBottomAfterRender(tab.id, { force: true });
    toast.show("子会话已刷新", "success");
  } catch (e) {
    setSideChatError(tab.id, formatError(e));
  }
}

async function archiveActiveChildSession() {
  const tab = activeProjectSideTab.value;
  if (
    !currentSession.value ||
    !tab ||
    tab.type !== "side_chat" ||
    !tab.sessionId
  )
    return;
  const draft = sideChatDraft(tab.id);
  // 归档只受「该子会话自身是否进行中」约束（与 tab 上的编辑按钮、同名关闭按钮同源）：
  // 主会话或其它子会话正在生成不应阻止本子会话归档。
  if (draft.pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  const parentSessionId = currentSession.value.id;
  const childSessionId = tab.sessionId;
  try {
    const archived = await bridge.agent.archiveChildSession(
      parentSessionId,
      childSessionId,
    );
    archivedSessionDetailCache.delete(childSessionId);
    const patchParent = (session: AgentSession): AgentSession => ({
      ...session,
      updatedAt: archived.archivedAt,
      childSessions: session.childSessions?.map((child) =>
        child.id === childSessionId
          ? { ...child, archivedAt: archived.archivedAt }
          : child,
      ),
    });
    if (currentSession.value?.id === parentSessionId) {
      currentSession.value = patchParent(currentSession.value);
      sessionCache.set(parentSessionId, toRaw(currentSession.value));
      syncProjectSideTabsFromSession(currentSession.value);
    } else {
      const cached = sessionCache.get(parentSessionId);
      if (cached) sessionCache.set(parentSessionId, patchParent(cached));
    }
    sessions.value = sessions.value.map((session) =>
      session.id === parentSessionId
        ? { ...session, updatedAt: archived.archivedAt }
        : session,
    );
    toast.show(t("agent.sessionArchived"), "success");
  } catch (e) {
    error.value = formatError(e);
  }
}

async function loadArchivedSessions(
  projectId = activeProjectId.value,
  page = archivedSessionPage.value,
  preferredSelectionId?: string,
  options: { select?: boolean } = {},
  keyword: string | undefined = undefined,
) {
  if (!projectId) {
    archivedSessions.value = [];
    archivedSessionGroupTotal.value = 0;
    archivedSessionItemTotal.value = 0;
    archivedSessionPage.value = 1;
    archivedSessionDetail.value = null;
    return;
  }
  const searchKeyword = keyword ?? archivedSessionSearchActive.value;
  archivedSessionsLoading.value = true;
  archivedSessionsError.value = "";
  try {
    const result = await bridge.agent.listArchivedSessions(
      projectId,
      page,
      ARCHIVED_SESSION_GROUP_PAGE_SIZE,
      searchKeyword || undefined,
    );
    archivedSessions.value = result.items;
    archivedSessionGroupTotal.value = result.total;
    archivedSessionItemTotal.value = result.totalItems;
    archivedSessionPage.value = result.page;
    const nextOpenState = { ...archivedSessionGroupsOpen.value };
    for (const group of archivedSessionGroups.value) {
      if (!(group.id in nextOpenState)) nextOpenState[group.id] = false;
    }
    archivedSessionGroupsOpen.value = nextOpenState;
    // 搜索命中是「分组级」的：有关键字时自动展开所有命中分组，否则用户还要逐条点开才看得到内容。
    if (searchKeyword) {
      const expandState = { ...archivedSessionGroupsOpen.value };
      for (const group of archivedSessionGroups.value) {
        expandState[group.id] = true;
      }
      archivedSessionGroupsOpen.value = expandState;
    }
    if (options.select === false) {
      archivedSessionDetail.value = null;
      return;
    }
    const selectedStillExists =
      archivedSessionDetail.value &&
      archivedSessions.value.some(
        (item) => item.id === archivedSessionDetail.value?.meta.id,
      );
    const preferredSelection = preferredSelectionId
      ? archivedSessions.value.find((item) => item.id === preferredSelectionId)
      : null;
    const nextSelection =
      preferredSelection ??
      (selectedStillExists
        ? archivedSessionDetail.value?.meta
        : archivedSessions.value[0]);
    if (nextSelection) {
      await previewArchivedSession(nextSelection.id);
    } else {
      archivedSessionDetail.value = null;
    }
  } catch (e) {
    archivedSessionsError.value = formatError(e);
  } finally {
    archivedSessionsLoading.value = false;
  }
}

async function openArchivedSessions(projectId: string, event?: Event) {
  event?.stopPropagation();
  activeProjectId.value = projectId;
  await bridge.agent.setActiveProject(projectId);
  archivedSessionGroupsOpen.value = {};
  archivedSessionPage.value = 1;
  archivedSessionDetail.value = null;
  archivedSessionRestoreState.value = null;
  archivedSessionPreviewVersion += 1;
  clearArchivedSessionSearch();
  showArchivedSessions.value = true;
  await loadArchivedSessions(projectId, 1, undefined, { select: false });
}

/** 清空搜索框与已生效关键字（含待触发的防抖，避免清空后又跳回搜索结果）。 */
function clearArchivedSessionSearch() {
  if (archivedSessionSearchTimer) {
    clearTimeout(archivedSessionSearchTimer);
    archivedSessionSearchTimer = null;
  }
  archivedSessionSearchKeyword.value = "";
  archivedSessionSearchActive.value = "";
}

/** 用户主动清空搜索（× / Esc）：还需把列表恢复成正常的归档列表。 */
function handleArchivedSessionSearchClear() {
  const hadActiveSearch = Boolean(archivedSessionSearchActive.value);
  clearArchivedSessionSearch();
  if (!hadActiveSearch) return;
  archivedSessionPage.value = 1;
  archivedSessionDetail.value = null;
  void loadArchivedSessions(activeProjectId.value, 1, undefined, {
    select: false,
  });
}

/** 搜索框输入：防抖后按关键字重新取第一页；清空时立刻回到正常列表。 */
function handleArchivedSessionSearchInput() {
  if (archivedSessionSearchTimer) {
    clearTimeout(archivedSessionSearchTimer);
    archivedSessionSearchTimer = null;
  }
  const nextKeyword = archivedSessionSearchKeyword.value.trim();
  if (!nextKeyword) {
    void applyArchivedSessionSearch("");
    return;
  }
  archivedSessionSearchTimer = setTimeout(() => {
    archivedSessionSearchTimer = null;
    void applyArchivedSessionSearch(nextKeyword);
  }, 280);
}

async function applyArchivedSessionSearch(keyword: string) {
  if (keyword === archivedSessionSearchActive.value) return;
  archivedSessionSearchActive.value = keyword;
  archivedSessionPage.value = 1;
  archivedSessionDetail.value = null;
  // 不在这里清空列表：loadArchivedSessions 会立刻置 loading 并整体替换，
  // 提前清空只会让搜索过程闪一次「没有找到匹配」。
  await loadArchivedSessions(activeProjectId.value, 1, undefined, {
    select: false,
  });
}

function cacheArchivedSessionDetail(detail: AgentArchivedSessionDetail) {
  archivedSessionDetailCache.delete(detail.meta.id);
  archivedSessionDetailCache.set(detail.meta.id, detail);
  while (
    archivedSessionDetailCache.size > ARCHIVED_SESSION_DETAIL_CACHE_LIMIT
  ) {
    const oldestId = archivedSessionDetailCache.keys().next().value as
      | string
      | undefined;
    if (!oldestId) break;
    archivedSessionDetailCache.delete(oldestId);
  }
}

async function previewArchivedSession(id: string) {
  const requestVersion = ++archivedSessionPreviewVersion;
  archivedSessionsError.value = "";
  const cached = archivedSessionDetailCache.get(id);
  if (cached) {
    archivedSessionDetail.value = cached;
    archivedSessionDetailLoading.value = false;
    return;
  }

  archivedSessionDetail.value = null;
  archivedSessionDetailLoading.value = true;
  try {
    const detail = await bridge.agent.getArchivedSessionDetail(id);
    if (requestVersion !== archivedSessionPreviewVersion) return;
    archivedSessionDetail.value = detail;
    if (detail) cacheArchivedSessionDetail(detail);
  } catch (e) {
    if (requestVersion === archivedSessionPreviewVersion) {
      archivedSessionsError.value = formatError(e);
    }
  } finally {
    if (requestVersion === archivedSessionPreviewVersion) {
      archivedSessionDetailLoading.value = false;
    }
  }
}

function archivedSessionTypeLabel(meta: AgentArchivedSessionMeta) {
  return meta.type === "main"
    ? t("agent.mainSession")
    : t("agent.childSession");
}

function maxIso(a = "", b = "") {
  return a.localeCompare(b) >= 0 ? a : b;
}

function minIso(a = "", b = "") {
  if (!a) return b;
  if (!b) return a;
  return a.localeCompare(b) <= 0 ? a : b;
}

function archivedGroupMessageCount(group: ArchivedSessionGroup) {
  return (
    (group.parent?.messageCount ?? 0) +
    group.children.reduce((sum, child) => sum + child.messageCount, 0)
  );
}

function archivedGroupIsOpen(groupId: string) {
  return archivedSessionGroupsOpen.value[groupId] ?? false;
}

function toggleArchivedGroup(groupId: string) {
  archivedSessionGroupsOpen.value = {
    ...archivedSessionGroupsOpen.value,
    [groupId]: !archivedGroupIsOpen(groupId),
  };
}

function formatArchivedTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(i18n.locale.value === "en" ? "en-US" : "zh-CN", {
    hour12: false,
  });
}

function isArchivedChildRestoreDisabled(
  meta?: AgentArchivedSessionMeta | null,
) {
  if (!meta || meta.type !== "child" || !meta.parentSessionId) return false;
  return archivedSessions.value.some(
    (item) => item.type === "main" && item.id === meta.parentSessionId,
  );
}

async function restoreArchivedSession(id: string) {
  const selectedMeta = archivedSessionDetail.value?.meta;
  if (
    !selectedMeta ||
    selectedMeta.id !== id ||
    archivedSessionRestoreState.value ||
    isArchivedChildRestoreDisabled(selectedMeta)
  )
    return;
  const restoredTitle = translateSessionTitle(i18n, selectedMeta.title);
  archivedSessionRestoreState.value = {
    id,
    phase: "restoring",
    title: restoredTitle,
  };
  const shouldKeepArchivedModalOpen = showArchivedSessions.value;
  const selectedGroupId =
    selectedMeta?.type === "child"
      ? selectedMeta.parentSessionId
      : selectedMeta?.id;
  const selectedGroup = selectedGroupId
    ? archivedSessionGroups.value.find((item) => item.id === selectedGroupId)
    : undefined;
  const nextArchivedSelectionId =
    selectedMeta?.type === "child"
      ? (() => {
          const children = selectedGroup?.children ?? [];
          const selectedIndex = children.findIndex(
            (item) => item.id === selectedMeta.id,
          );
          if (selectedIndex < 0) return undefined;
          return (
            children
              .slice(selectedIndex + 1)
              .find((item) => item.id !== selectedMeta.id)?.id ??
            children.find((item) => item.id !== selectedMeta.id)?.id
          );
        })()
      : selectedGroup?.children[0]?.id;
  const remainingSelectedGroupItems = selectedGroup
    ? Number(Boolean(selectedGroup.parent && selectedGroup.parent.id !== id)) +
      selectedGroup.children.filter((item) => item.id !== id).length
    : 0;
  const removesArchivedGroup = Boolean(
    selectedGroup && remainingSelectedGroupItems === 0,
  );
  const projectSessionsWereLoaded = Boolean(
    selectedMeta?.projectId &&
    loadedSessionProjectIds.value.includes(selectedMeta.projectId),
  );
  try {
    const restored = await bridge.agent.restoreArchivedSession(id);
    archivedSessionDetailCache.delete(id);
    archivedSessions.value = archivedSessions.value.filter(
      (item) => item.id !== id,
    );
    archivedSessionItemTotal.value = Math.max(
      0,
      archivedSessionItemTotal.value - 1,
    );

    if (restored.type === "main") {
      const restoredMeta: AgentSessionMeta = {
        id: restored.id,
        projectId: restored.projectId,
        modelId: restored.modelId,
        title: restored.title,
        description: restored.description,
        createdAt: restored.createdAt,
        updatedAt: restored.updatedAt,
        messageCount: restored.messageCount,
      };
      sessions.value = [
        restoredMeta,
        ...sessions.value.filter((item) => item.id !== restored.id),
      ];
      if (projectSessionsWereLoaded) {
        await selectSession(restored.id);
      } else {
        await loadSessionsForProject(restored.projectId);
        await selectSession(restored.id);
      }
    } else if (restored.parentSessionId) {
      if (
        !projectSessionsWereLoaded &&
        currentSession.value?.id !== restored.parentSessionId
      ) {
        await loadSessionsForProject(restored.projectId);
      }
      const parentUpdatedAt = restored.parentUpdatedAt ?? restored.updatedAt;
      const patchParent = (parent: AgentSession): AgentSession => ({
        ...parent,
        updatedAt: parentUpdatedAt,
        childSessions: parent.childSessions?.map((child) =>
          child.id === restored.id
            ? { ...child, archivedAt: undefined, updatedAt: restored.updatedAt }
            : child,
        ),
      });
      if (currentSession.value?.id === restored.parentSessionId) {
        const refreshed = patchParent(currentSession.value);
        currentSession.value = refreshed;
        sessionCache.set(refreshed.id, toRaw(refreshed));
        syncProjectSideTabsFromSession(refreshed);
      } else {
        const cached = sessionCache.get(restored.parentSessionId);
        if (cached)
          sessionCache.set(restored.parentSessionId, patchParent(cached));
      }
      sessions.value = sessions.value.map((item) =>
        item.id === restored.parentSessionId
          ? { ...item, updatedAt: parentUpdatedAt }
          : item,
      );
    }

    // 仅当恢复后当前页被删空时才重新取一页，避免每次恢复都重复解析归档列表。
    if (removesArchivedGroup && archivedSessionGroupTotal.value > 0) {
      archivedSessionGroupTotal.value = Math.max(
        0,
        archivedSessionGroupTotal.value - 1,
      );
    }
    if (!archivedSessions.value.length && archivedSessionGroupTotal.value > 0) {
      archivedSessionRestoreState.value = {
        id,
        phase: "completed",
        title: restoredTitle,
        nextTitle: undefined,
      };
      await waitMs(620);
      await loadArchivedSessions(
        restored.projectId,
        Math.min(
          archivedSessionPage.value,
          Math.max(1, archivedSessionPageCount.value),
        ),
        nextArchivedSelectionId,
      );
    } else {
      const nextSelection = nextArchivedSelectionId
        ? archivedSessions.value.find(
            (item) => item.id === nextArchivedSelectionId,
          )
        : archivedSessions.value[0];
      archivedSessionRestoreState.value = {
        id,
        phase: "completed",
        title: restoredTitle,
        nextTitle: nextSelection
          ? translateSessionTitle(i18n, nextSelection.title)
          : undefined,
      };
      await waitMs(nextSelection ? 620 : 520);
      if (nextSelection) {
        await previewArchivedSession(nextSelection.id);
      } else {
        archivedSessionDetail.value = null;
      }
    }
    archivedSessionRestoreState.value = null;
    if (shouldKeepArchivedModalOpen) {
      showArchivedSessions.value = true;
    }
    toast.show(t("agent.sessionRestored"), "success");
  } catch (e) {
    archivedSessionRestoreState.value = null;
    if (shouldKeepArchivedModalOpen) {
      showArchivedSessions.value = true;
    }
    archivedSessionsError.value = formatError(e);
  }
}

function requestDeleteArchivedSession(
  meta: AgentArchivedSessionMeta,
  event?: Event,
) {
  event?.stopPropagation();
  if (archivedSessionsLoading.value || archivedSessionDetailLoading.value)
    return;
  pendingDeleteArchivedSession.value = meta;
}

function cancelDeleteArchivedSession() {
  pendingDeleteArchivedSession.value = null;
}

async function confirmDeleteArchivedSession() {
  const meta = pendingDeleteArchivedSession.value;
  if (!meta) return;
  pendingDeleteArchivedSession.value = null;
  await deleteArchivedSession(meta);
}

async function deleteArchivedSession(
  meta: AgentArchivedSessionMeta,
  event?: Event,
) {
  event?.stopPropagation();
  const shouldKeepArchivedModalOpen = showArchivedSessions.value;
  try {
    if (meta.type === "main") {
      await bridge.agent.deleteSession(meta.id);
      sessionCache.delete(meta.id);
      clearMainComposerDraft(meta.id);
      removeProjectSideSessionCache(meta.id);
      // 归档区删除主会话：卸载其常驻主会话 CLI 面板。
      releaseMainCliPanel(meta.id);
      if (currentSession.value?.id === meta.id) {
        currentSession.value = null;
        pendingDeleteProjectSideTabId.value = null;
        syncProjectSideTabsFromSession(null);
      }
    } else if (meta.parentSessionId) {
      await bridge.agent.deleteChildSession(meta.parentSessionId, meta.id);
      // 与右侧标签删除一致：回合进行中 selectSession 优先读 sessionPendingSnapshots，
      // 必须一并清理，否则切走再切回来已删除的子会话会从旧快照里重新出现。
      removeCachedParentChildSession(meta.parentSessionId, meta.id);
      if (currentSession.value?.id === meta.parentSessionId) {
        const refreshed = await bridge.agent.getSession(meta.parentSessionId);
        if (refreshed) {
          currentSession.value = refreshed;
          sessionCache.set(refreshed.id, cloneSession(refreshed));
          syncProjectSideTabsFromSession(refreshed);
        }
      }
      delete sideChatDrafts.value[meta.id];
      sideChatStreams.delete(meta.id);
    }
    if (archivedSessionDetail.value?.meta.id === meta.id) {
      archivedSessionDetail.value = null;
    }
    await loadSessionsForProject(meta.projectId);
    await loadArchivedSessions(meta.projectId);
    if (shouldKeepArchivedModalOpen) {
      showArchivedSessions.value = true;
    }
    toast.show(t("agent.sessionDeleted"), "success");
  } catch (e) {
    if (shouldKeepArchivedModalOpen) {
      showArchivedSessions.value = true;
    }
    archivedSessionsError.value = formatError(e);
  }
}

function isAbortedError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return (
    unwrapErrorMessage(message) === AgentErrors.ABORTED ||
    message.includes(AgentErrors.ABORTED)
  );
}

function isSessionNotFoundError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return (
    unwrapErrorMessage(message) === AgentErrors.SESSION_NOT_FOUND ||
    message.includes(AgentErrors.SESSION_NOT_FOUND)
  );
}

function getAgentPromptLocale(): AppLocale {
  return i18n.locale.value === "en" ? "en" : "zh-CN";
}

/* ---------------------------------------------------------------- 追问建议 */

/**
 * 当前会话里被请求过追问建议的回答，按 `${sessionId}:${answerDigest}` 记。
 *
 * ── 为什么需要一个「已请求」账本 ────────────────────────────────────────────
 * 推断是回合结束后的旁路调用，但触发它的时机（消息落盘 → 列表重渲染）会出现多次：
 * 同一轮可能因为重挂载、切会话再切回而被「看起来像新的结束」撞上两三遍。
 * 若不加去重，用户会看到按钮闪一下又变、同时白烧两三次模型调用。
 *
 * 键刻意用「会话 + 回答开头」而不是消息 id：三条入口（主会话 / 侧栏子会话 /
 * 并行需求）在渲染层拿到的 id 来源不同，而回答正文是唯一共同的锚点。
 * 只放内存不落盘：重启后历史消息本来就带着 followUps（主进程已落盘），不需要重推。
 */
const followUpRequestedKeys = new Set<string>()
/**
 * 账本上限。
 *
 * 键里带着回答正文前 160 字，一条约 200 字符；不设上限时一个开上几天、跑过上千轮的
 * 会话会无意义地攒住几百 KB。这里是纯去重用途，旧的键丢掉没有任何副作用 ——
 * 最坏情况只是很久以前某条回答被重复推断一次（而那时它早已带着 followUps 了）。
 */
const FOLLOW_UP_REQUESTED_KEYS_MAX = 300

function rememberFollowUpRequest(key: string) {
  followUpRequestedKeys.add(key)
  if (followUpRequestedKeys.size <= FOLLOW_UP_REQUESTED_KEYS_MAX) return
  // Set 保持插入顺序，删最老的那个即可，不需要额外维护队列。
  const oldest = followUpRequestedKeys.values().next().value
  if (oldest) followUpRequestedKeys.delete(oldest)
}

function followUpRequestKey(sessionId: string, answer: string) {
  // 取正文前 160 字做指纹：同一会话里连续两轮回答的开头几乎不会完全一致，
  // 而没有必要为此去算哈希（这里只做去重，不要求密码学强度）。
  return `${sessionId}:${answer.trim().slice(0, 160)}`;
}

/**
 * 取「最后一轮问答」：最近一条助手消息 + 它前面最近一条用户消息。
 *
 * 为什么不直接取 messages 尾部两条：助手消息之间可能夹着工具回执、错误提示，
 * 甚至可能同时有 user / assistant 交替之外的记录，按「往前各找一条」更稳。
 */
function lastTurnPair(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const answer = messages[index];
    if (answer?.role !== "assistant" || !answer.content?.trim()) continue;
    let question = "";
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      if (messages[cursor]?.role === "user") {
        question = messages[cursor].content?.trim() ?? "";
        break;
      }
    }
    return { answer, question };
  }
  return null;
}

/**
 * 请求一次追问建议并把它挂到消息上。
 *
 * 三个入口只有「归属」不同，其余完全一样，因此统一走这一个函数：
 *  - 主会话：只给 sessionId；
 *  - 侧栏子会话（含并行需求）：给 sessionId + childSessionId / parallelRequirement。
 *
 * 结果除了落到磁盘，还要立刻回写渲染层的内存态 —— 否则磁盘上有了、界面要等
 * 下次刷新才出现，用户点完一次发送再回来才看到按钮，体验是断的。
 */
async function requestFollowUps(options: {
  sessionId: string;
  messages: ChatMessage[];
  locale?: AppLocale;
  childSessionId?: string;
  parallelRequirement?: { projectId: string; requirementId: string };
}): Promise<{ messageId: string; suggestions: string[] } | null> {
  const pair = lastTurnPair(options.messages);
  if (!pair) return null;
  // 已经有建议（历史回放 / 本轮刚生成过）：不再重复推断。
  if (pair.answer.followUps?.length) return null;

  const key = followUpRequestKey(options.sessionId, pair.answer.content);
  if (followUpRequestedKeys.has(key)) return null;
  rememberFollowUpRequest(key);

  try {
    const result = await bridge.agent.suggestFollowUps({
      sessionId: options.sessionId,
      question: pair.question,
      answer: pair.answer.content,
      locale: options.locale ?? getAgentPromptLocale(),
      childSessionId: options.childSessionId,
      parallelRequirement: options.parallelRequirement,
    });
    if (!result.suggestions.length) return null;
    return { messageId: pair.answer.id, suggestions: result.suggestions };
  } catch {
    // 纯增强层：任何失败都只是「这次没有按钮」，不打扰用户。
    return null;
  }
}

/**
 * 把建议写回消息数组，**返回新数组**而不是就地改原对象。
 *
 * ── 为什么必须换成新数组 ──────────────────────────────────────────────────
 * 这个函数拿到的是主进程刚返回的普通对象，它未必是 Vue 的响应式代理
 * （`draft.session` / `parallelRequirementGroups` 里存的是同一份原始引用）。
 * 就地 `messages[i].followUps = …` 只改了原始对象、不触发依赖，界面不会更新。
 * 由调用方把新数组挂回**它自己那条响应式路径**上，才能保证按钮真的出现。
 */
function withFollowUps(
  messages: ChatMessage[],
  target: { messageId: string; suggestions: string[] },
): ChatMessage[] | null {
  const index = messages.findIndex((item) => item.id === target.messageId);
  if (index < 0) return null;
  const next = [...messages];
  next[index] = { ...next[index], followUps: target.suggestions };
  return next;
}

/**
 * 主会话回合结束后补上追问建议。
 *
 * 走 sessionCache 而不是 currentSession：用户很可能在等这一轮的时候已经切走了，
 * 此时建议仍要落到那个会话的缓存里，切回来就能看到（而不是等下次发送才出现）。
 */
async function refreshFollowUpsForMainSession(sessionId: string) {
  const cached = currentSession.value?.id === sessionId
    ? currentSession.value
    : sessionCache.get(sessionId);
  if (!cached?.messages?.length) return;

  const result = await requestFollowUps({
    sessionId,
    messages: cached.messages,
  });
  if (!result) return;

  // 推断期间用户可能又发了一轮 / 删了消息：以「此刻」的对象为准再写一次。
  if (currentSession.value?.id === sessionId) {
    const next = withFollowUps(currentSession.value.messages, result);
    if (!next) return;
    // 走 currentSession 的响应式路径赋值，消息列表才会重渲染。
    currentSession.value = { ...currentSession.value, messages: next };
    sessionCache.set(sessionId, cloneSession(currentSession.value));
    return;
  }
  const snapshot = sessionCache.get(sessionId);
  if (!snapshot) return;
  const next = withFollowUps(snapshot.messages, result);
  if (!next) return;
  // 不在当前视图：只更新缓存快照，切回来时自然带上。
  sessionCache.set(sessionId, { ...snapshot, messages: next });
}

/**
 * 侧栏子会话 / 并行需求子会话回合结束后补上追问建议。
 *
 * 归属信息必须显式带出去：子会话的正文在主会话的 childSessions 里（或项目的
 * parallel-requirements.json 里），主进程只凭 sessionId 定位不到该写哪一条。
 *
 * `apply` 用来把带建议的**新子会话对象**挂回上层自己的响应式路径
 * （侧栏草稿 / 主会话缓存 / 并行需求组）；不挂回去界面不会更新。
 */
async function refreshFollowUpsForSideSession(options: {
  session: AgentChildSession | null | undefined;
  childSessionId?: string;
  parallelRequirement?: { projectId: string; requirementId: string };
  apply?: (session: AgentChildSession) => void | Promise<void>;
}) {
  const session = options.session;
  if (!session?.messages?.length) return;
  const result = await requestFollowUps({
    sessionId: session.id,
    messages: session.messages,
    childSessionId: options.childSessionId,
    parallelRequirement: options.parallelRequirement,
  });
  if (!result) return;
  const next = withFollowUps(session.messages, result);
  if (!next) return;
  const updatedSession: AgentChildSession = {
    ...session,
    messages: next,
    updatedAt: new Date().toISOString(),
  };
  try {
    await options.apply?.(updatedSession);
  } catch {
    // 挂回失败不影响磁盘结果：下次打开会话仍能读到建议。
  }
}

const canSend = computed(
  () =>
    (input.value.trim().length > 0 || pendingAttachments.value.length > 0) &&
    !isCurrentSessionPending.value,
);

const cliCanSend = computed(
  () =>
    (cliInput.value.trim().length > 0 ||
      cliPendingAttachments.value.length > 0) &&
    !isCurrentSessionPending.value,
);

// CLI 模式下底栏复用完整 ChatComposer，但输入源切换为 CLI 专属状态。
const effectiveComposerInput = computed({
  get: () => (isCliAgentMode.value ? cliInput.value : input.value),
  set: (value: string) => {
    if (isCliAgentMode.value) cliInput.value = value;
    else input.value = value;
  },
});

function clampSidebarWidth(width: number) {
  const layout = layoutEl.value;
  const layoutMax = layout
    ? layout.getBoundingClientRect().width - SIDEBAR_CHAT_MIN
    : SIDEBAR_WIDTH_MAX;
  return Math.min(
    SIDEBAR_WIDTH_MAX,
    layoutMax,
    Math.max(SIDEBAR_WIDTH_MIN, width),
  );
}

function clampComposerHeightFor(
  height: number,
  container: HTMLElement | null,
  minHeight: number,
) {
  const layoutMax = container
    ? container.getBoundingClientRect().height - COMPOSER_MESSAGES_MIN
    : COMPOSER_HEIGHT_MAX;
  return Math.min(COMPOSER_HEIGHT_MAX, layoutMax, Math.max(minHeight, height));
}

function clampComposerHeight(height: number) {
  return clampComposerHeightFor(
    height,
    chatMainEl.value,
    composerMinHeight.value,
  );
}

function sideChatComposerMinHeight(tabId: string) {
  return sideChatDraft(tabId).pendingAttachments.length
    ? COMPOSER_HEIGHT_WITH_ATTACHMENTS_MIN
    : COMPOSER_HEIGHT_MIN;
}

/**
 * 子会话输入区的「默认高度」：新建标签时的初始高度，以及展开侧栏时重置到的高度。
 *
 * 与最小值分开：最小值决定用户能把输入区拖到多小（仍是 `COMPOSER_HEIGHT_MIN`），
 * 这里只决定「没动过时的初始观感」，所以才需要给得比主会话高一档。
 */
function sideChatComposerDefaultHeight(tabId: string) {
  // 有附件时不再低于常规默认值：输入区一旦被撑高就不该在加附件时反而变矮。
  return sideChatDraft(tabId).pendingAttachments.length
    ? Math.max(COMPOSER_HEIGHT_WITH_ATTACHMENTS_MIN, SIDE_COMPOSER_HEIGHT_DEFAULT)
    : SIDE_COMPOSER_HEIGHT_DEFAULT;
}

function resetSideChatComposerHeights() {
  for (const tabId of Object.keys(sideChatDrafts.value)) {
    sideChatDraft(tabId).composerHeight = sideChatComposerDefaultHeight(tabId);
  }
}

function sideChatPanelElement(tabId: string) {
  return sideChatPanelEls.value[tabId] ?? sideChatPanelEl.value;
}

function sideChatMessagesElement(tabId: string) {
  return sideChatMessageEls.value[tabId] ?? sideChatMessagesEl.value;
}

function setSideChatPanelRef(tabId: string, el: unknown) {
  sideChatPanelEls.value[tabId] = el instanceof HTMLElement ? el : null;
  if (activeProjectSideTabId.value === tabId) {
    sideChatPanelEl.value = sideChatPanelEls.value[tabId];
  }
}

function setSideChatMessagesRef(tabId: string, el: unknown) {
  sideChatMessageEls.value[tabId] = el instanceof HTMLElement ? el : null;
  if (activeProjectSideTabId.value === tabId) {
    sideChatMessagesEl.value = sideChatMessageEls.value[tabId];
  }
}

function setSideMessagesSearchRootRef(tabId: string, el: unknown) {
  if (!tabId) return;
  sideMessagesSearchRootEls.value[tabId] =
    el instanceof HTMLElement ? el : null;
}

// 子会话面板“是否显示”（当前会话 + 当前激活 tab）。
// 与主会话一致：非可见的非执行子会话切走时会销毁（v-if），避免隐藏 DOM 累积导致卡顿。
function isProjectSideChatPanelActive(panel: CachedSideChatPanel) {
  return (
    currentSession.value?.id === panel.sessionId &&
    activeProjectSideTabId.value === panel.tab.id
  );
}

// 子会话面板“是否保留在 DOM 中”。
// 正在执行任务（pending）的子会话必须保活 DOM，避免任务中断；
// 其余非可见的子会话用 v-if 销毁重建，切换回来时从 sideChatDraft 恢复数据。
// CLI 模式下子会话是真正的终端，切换标签不能销毁（否则终端会话会关闭），
// 因此当前会话的 CLI 子会话面板一律保活。
function isProjectSideChatPanelMounted(panel: CachedSideChatPanel) {
  if (isProjectSideChatPanelActive(panel)) return true;
  if (isCliAgentMode.value && currentSession.value?.id === panel.sessionId)
    return true;
  return Boolean(sideChatDrafts.value[panel.tab.id]?.pending);
}

function clampSideChatComposerHeight(tabId: string, height: number) {
  return clampComposerHeightFor(
    height,
    sideChatPanelElement(tabId),
    sideChatComposerMinHeight(tabId),
  );
}

function clampProjectSidePanelWidth(width: number) {
  const layout = layoutEl.value;
  const dynamicMaxWidth = Math.max(
    PROJECT_SIDE_PANEL_WIDTH_MIN,
    PROJECT_SIDE_PANEL_WIDTH_MAX.value,
  );
  const layoutMax = layout
    ? layout.getBoundingClientRect().width -
      sidebarWidth.value -
      PROJECT_SIDE_PANEL_CHAT_MIN
    : dynamicMaxWidth;
  const maxWidth = Math.max(
    PROJECT_SIDE_PANEL_WIDTH_MIN,
    Math.min(dynamicMaxWidth, layoutMax),
  );
  return Math.min(maxWidth, Math.max(PROJECT_SIDE_PANEL_WIDTH_MIN, width));
}

function syncProjectSidePanelWidth(shouldPersist = false) {
  const next = clampProjectSidePanelWidth(projectSidePanelWidth.value);
  if (next !== projectSidePanelWidth.value) {
    projectSidePanelWidth.value = next;
  }
  if (shouldPersist) {
    persistStoredNumber(
      PROJECT_SIDE_PANEL_WIDTH_STORAGE_KEY,
      projectSidePanelWidth.value,
    );
  }
}

function handleComposerHeightChange(height: number) {
  // 不减小高度，避免用户正在输入时，高度突然减小
  if (height <= composerHeight.value) return;
  composerHeight.value = clampComposerHeight(height);
}

function handleSideChatComposerHeightChange(tabId: string, height: number) {
  const draft = sideChatDraft(tabId);
  // 不减小高度，避免用户正在输入时，高度突然减小
  if (height <= draft.composerHeight) return;
  draft.composerHeight = clampSideChatComposerHeight(tabId, height);
}

function loadStoredNumber(key: string, fallback: number) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  } catch {
    /* ignore */
  }
  return fallback;
}

function persistStoredNumber(key: string, value: number) {
  try {
    localStorage.setItem(key, String(Math.round(value)));
  } catch {
    /* ignore */
  }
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
    if (projectSidePanelOpen.value) {
      syncProjectSidePanelWidth();
    }
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    stopSidebarResize = null;
  }

  function onUp() {
    persistStoredNumber(SIDEBAR_WIDTH_STORAGE_KEY, sidebarWidth.value);
    if (projectSidePanelOpen.value) {
      syncProjectSidePanelWidth(true);
    }
    cleanup();
  }

  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopSidebarResize = cleanup;
}

function startComposerHeightResize(
  event: MouseEvent,
  options: {
    getHeight: () => number;
    setHeight: (height: number) => void;
    clamp: (height: number) => number;
    onDone?: () => void;
  },
) {
  if (event.button !== 0) return;
  event.preventDefault();
  stopComposerResize?.();

  const startY = event.clientY;
  const startHeight = options.getHeight();

  function onMove(moveEvent: MouseEvent) {
    const next = startHeight + (startY - moveEvent.clientY);
    options.setHeight(options.clamp(next));
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    stopComposerResize = null;
  }

  function onUp() {
    options.onDone?.();
    cleanup();
  }

  document.body.style.cursor = "row-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopComposerResize = cleanup;
}

function startComposerResize(event: MouseEvent) {
  startComposerHeightResize(event, {
    getHeight: () => composerHeight.value,
    setHeight: (height) => {
      composerHeight.value = height;
    },
    clamp: clampComposerHeight,
    onDone: () => {
      mainComposerDefaultHeight.value = composerHeight.value;
      persistStoredNumber(COMPOSER_HEIGHT_STORAGE_KEY, composerHeight.value);
    },
  });
}

function startSideChatComposerResize(event: MouseEvent, tabId: string) {
  const draft = isCliAgentMode.value
    ? sideCliDraft(tabId)
    : sideChatDraft(tabId);
  startComposerHeightResize(event, {
    getHeight: () => draft.composerHeight,
    setHeight: (height) => {
      draft.composerHeight = height;
    },
    clamp: (height) =>
      isCliAgentMode.value
        ? clampComposerHeightFor(
            height,
            sideChatPanelElement(tabId),
            sideCliComposerMinHeight(tabId),
          )
        : clampSideChatComposerHeight(tabId, height),
  });
}

function startProjectSidePanelResize(event: MouseEvent) {
  if (event.button !== 0 || !projectSidePanelOpen.value) return;
  event.preventDefault();
  stopProjectSidePanelResize?.();
  syncProjectSidePanelWidth();
  projectSidePanelResizing.value = true;

  const startX = event.clientX;
  const startWidth = projectSidePanelWidth.value;

  function onMove(moveEvent: MouseEvent) {
    const next = startWidth + (startX - moveEvent.clientX);
    projectSidePanelWidth.value = clampProjectSidePanelWidth(next);
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    projectSidePanelResizing.value = false;
    stopProjectSidePanelResize = null;
  }

  function onUp() {
    persistStoredNumber(
      PROJECT_SIDE_PANEL_WIDTH_STORAGE_KEY,
      projectSidePanelWidth.value,
    );
    cleanup();
  }

  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopProjectSidePanelResize = cleanup;
}

async function sendCurrentSessionMessage(
  content: string,
  attachments: MessageAttachment[] = [],
  slashChips?: SlashChipMeta[],
  /**
   * 这条消息是不是来自「已超时」的 ask-me 卡片。
   *
   * 只影响两处提示：会话正在跑时给一句「正在生成」而不是静默丢弃，
   * 以及发送失败时提示用户「可以重新点一次」。消息本身与普通输入完全一样。
   */
  fromAskCard = false,
) {
  if (!content.trim() && !attachments.length && !slashChips?.length) return;
  if (!projects.value.length) {
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }
  if (!currentSession.value && !activeProjectId.value) {
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }
  setMainError("");

  if (!currentSession.value) {
    await handleNewChat();
  }
  if (!currentSession.value) return;

  const sessionId = currentSession.value.id;
  if (isSessionPending(sessionId)) {
    /*
     * 点了「已超时」的卡片，但本会话正在跑另一轮：不能静默 return ——
     * 用户刚点完按钮，什么都没有发生，只会以为按钮坏了。
     */
    if (fromAskCard) toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  const currentTrustDepth = currentComposerTrustDepth();
  trustDepth.value = currentTrustDepth;
  userScrolledUp.value = false;

  const optimisticUserMessage: ChatMessage = {
    id: crypto.randomUUID(),
    role: "user",
    content,
    createdAt: new Date().toISOString(),
    attachments: attachments.length ? attachments : undefined,
    slashChips: slashChips?.length ? slashChips : undefined,
  };
  currentSession.value.messages.push(optimisticUserMessage);
  sessionPendingSnapshots.set(sessionId, cloneSession(currentSession.value));
  markSessionPending(sessionId);
  currentRoundTokenUsage.value = undefined;
  turnFileChanges.value = [];
  mainSessionStream(sessionId).reset();
  await scrollToBottom({ force: true });

  try {
    if (requestedAbortSessionIds.has(sessionId))
      throw new Error(AgentErrors.ABORTED);
    const updated = await bridge.agent.sendMessage(sessionId, {
      content,
      attachments: attachments.length ? attachments : undefined,
      locale: getAgentPromptLocale(),
      trustDepth: currentTrustDepth,
      slashChips: slashChips?.length ? slashChips : undefined,
    });
    sessionCache.set(sessionId, structuredClone(toRaw(updated)));
    upsertSessionMetaFromDetail(updated);
    if (currentSession.value?.id === sessionId) {
      currentSession.value = updated;
      currentRoundTokenUsage.value = lastMessageTokenUsage(updated.messages);
    }
    emit("agent-reply-completed", sessionId);
    // 用户已经在看别的会话：右上角留一条常驻提示，点它可直接跳回本会话。
    notifySessionRunCompleted(sessionId);
    // 追问建议是旁路推断：不 await，回合已结束，按钮晚一拍出现即可。
    void refreshFollowUpsForMainSession(sessionId);
  } catch (e) {
    if (isAbortedError(e)) {
      const restored = await refreshSessionDetail(sessionId);
      if (currentSession.value?.id === sessionId) {
        currentSession.value = restored;
        currentRoundTokenUsage.value = undefined;
      }
    } else {
      const message = formatError(e);
      // 普通网络/模型错误也可能已经在后端持久化了真实 user message 和错误 assistant。
      // 无论用户是否已切换会话，都同步缓存，保证下一次“编辑”使用磁盘中的真实 messageId。
      await refreshMainSessionAfterTurnFailure(sessionId);
      if (currentSession.value?.id === sessionId) {
        setMainError(message);
        scheduleMainErrorAutoClose(message);
        currentRoundTokenUsage.value = undefined;
      }
    }
  } finally {
    requestedAbortSessionIds.delete(sessionId);
    sessionPendingSnapshots.delete(sessionId);
    unmarkSessionPending(sessionId);
    if (currentSession.value?.id === sessionId) {
      turnFileChanges.value = [];
      mainSessionStream(sessionId).reset();
    }
  }
}

async function editCurrentSessionMessage(
  messageId: string,
  content: string,
  attachments: MessageAttachment[] = [],
  slashChips?: SlashChipMeta[],
) {
  if (!content.trim() && !attachments.length) return;
  const session = currentSession.value;
  if (!session || isSessionPending(session.id)) return;
  if (editableMainMessageId.value !== messageId) return;

  const originalMessage = session.messages.find(
    (message) => message.id === messageId,
  );
  if (!originalMessage) return;

  setMainError("");
  const sessionId = session.id;
  const currentTrustDepth = currentComposerTrustDepth();
  trustDepth.value = currentTrustDepth;
  userScrolledUp.value = false;
  const optimisticUserMessage: ChatMessage = {
    id: crypto.randomUUID(),
    role: "user",
    content,
    createdAt: new Date().toISOString(),
    // 编辑重发以输入框为准：附件已随编辑一起回填（见 handleEditMainMessage），
    // 用户若在编辑态把附件删掉，这里必须跟着清空，不能回退成原消息的附件。
    attachments: attachments.length ? attachments : undefined,
    slashChips: slashChips?.length ? slashChips : originalMessage.slashChips,
  };
  currentSession.value = {
    ...session,
    messages: replaceMessageTail(
      session.messages,
      messageId,
      optimisticUserMessage,
    ),
  };
  sessionPendingSnapshots.set(sessionId, cloneSession(currentSession.value));
  markSessionPending(sessionId);
  currentRoundTokenUsage.value = undefined;
  turnFileChanges.value = [];
  mainSessionStream(sessionId).reset();
  await scrollToBottom({ force: true });

  try {
    if (requestedAbortSessionIds.has(sessionId))
      throw new Error(AgentErrors.ABORTED);
    const updated = await bridge.agent.editLastMessage(sessionId, messageId, {
      content,
      // 编辑重发以输入框为准：附件已随编辑一起回填，用户删掉的必须真正清空。
      // 主进程约定 `attachments === undefined` 表示「沿用原消息附件」，
      // 因此这里显式传数组（可能为空），不能用 undefined 兜底。
      attachments,
      locale: getAgentPromptLocale(),
      trustDepth: currentTrustDepth,
      slashChips: slashChips?.length ? slashChips : originalMessage.slashChips,
    });
    sessionCache.set(sessionId, structuredClone(toRaw(updated)));
    upsertSessionMetaFromDetail(updated);
    if (currentSession.value?.id === sessionId) {
      currentSession.value = updated;
      currentRoundTokenUsage.value = lastMessageTokenUsage(updated.messages);
    }
    emit("agent-reply-completed", sessionId);
    // 用户已经在看别的会话：右上角留一条常驻提示，点它可直接跳回本会话。
    notifySessionRunCompleted(sessionId);
  } catch (e) {
    if (isAbortedError(e)) {
      const restored = await refreshSessionDetail(sessionId);
      if (currentSession.value?.id === sessionId) {
        currentSession.value = restored;
        currentRoundTokenUsage.value = undefined;
      }
    } else {
      const message = formatError(e);
      // 编辑重试也可能在后端已经完成替换并追加错误 assistant，失败后重新同步真实会话。
      await refreshMainSessionAfterTurnFailure(sessionId);
      if (currentSession.value?.id === sessionId) {
        setMainError(message);
        scheduleMainErrorAutoClose(message);
        currentRoundTokenUsage.value = undefined;
      }
    }
  } finally {
    requestedAbortSessionIds.delete(sessionId);
    sessionPendingSnapshots.delete(sessionId);
    unmarkSessionPending(sessionId);
    if (currentSession.value?.id === sessionId) {
      turnFileChanges.value = [];
      mainSessionStream(sessionId).reset();
    }
  }
}

function handleEditMainMessage(message: ChatMessage) {
  if (message.id !== editableMainMessageId.value) return;
  editingMainMessageId.value = message.id;
  input.value = message.content;
  revokeAttachmentPreviews(pendingAttachments.value);
  // 编辑已有提问：连同该消息的图片/文件附件一起回填到输入框，
  // 否则用户改文字重发时会悄悄丢掉原附件。
  pendingAttachments.value = toPendingAttachments(message.attachments);
  // 记住这批附件来自被编辑的提问：用户后来放弃编辑时只回滚它们，不动他自己新加的。
  editingMainAttachmentIds.value = (message.attachments ?? []).map(
    (item) => item.id,
  );
  cacheCurrentMainComposerDraft();
  clearChatTextSelection();
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

/**
 * 输入框失焦时退出「编辑上一条提问」状态。
 *
 * 场景：用户点了某条提问的「编辑」，输入框被回填了原文本；随后他清空输入框、
 * 把注意力移到别处，说明并不想改那条提问。此后输入的内容应当按新问题发送，
 * 而不是又一次「编辑重发」覆盖掉原来那条。
 *
 * 判据严格到「输入框为空 + 已失焦」两件事同时成立：
 *   - 只清空不失焦（例如全选删除后继续打字）仍算编辑，用户可以照常改写重发；
 *   - 只失焦不清空（例如点消息列表看看、再点回来）也算编辑，草稿不该丢。
 *
 * 同时撤掉编辑时由原提问回填的附件：它们属于那条被放弃修改的提问，
 * 留着会让下一条新问题莫名带上旧图。用户自己后来加的附件不受影响。
 */
function handleMainComposerInputBlur() {
  if (!editingMainMessageId.value) return;
  if (input.value.trim()) return;
  editingMainMessageId.value = null;
  pendingAttachments.value = discardEditingReplacedAttachments(
    pendingAttachments.value,
    editingMainAttachmentIds.value,
  );
  editingMainAttachmentIds.value = [];
  cacheCurrentMainComposerDraft();
}

/** 子会话（含并行的需求子会话）同上的编辑态退出逻辑。 */
function handleSideChatInputBlur(tabId: string) {
  const draft = sideChatDraft(tabId);
  if (!draft.editingMessageId) return;
  if (draft.input.trim()) return;
  draft.editingMessageId = null;
  draft.pendingAttachments = discardEditingReplacedAttachments(
    draft.pendingAttachments,
    draft.editingAttachmentIds,
  );
  draft.editingAttachmentIds = [];
}

async function submitMainComposerMessage(slashChips?: SlashChipMeta[]) {
  const content = input.value.trim();
  const attachments = toMessageAttachments(pendingAttachments.value);
  const editingMessageId = editingMainMessageId.value;
  input.value = "";
  editingMainMessageId.value = null;
  editingMainAttachmentIds.value = [];
  revokeAttachmentPreviews(pendingAttachments.value);
  pendingAttachments.value = [];
  cacheCurrentMainComposerDraft();
  if (editingMessageId) {
    await editCurrentSessionMessage(
      editingMessageId,
      content,
      attachments,
      slashChips,
    );
  } else {
    await sendCurrentSessionMessage(content, attachments, slashChips);
  }
}

async function handleSend(slashChips?: SlashChipMeta[]) {
  const hasChips = Boolean(slashChips?.length);
  if (!canSend.value && !hasChips) return;
  if (!projects.value.length) {
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }
  if (!currentSession.value && !activeProjectId.value) {
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }
  // 并发限制按会话判定：只有当前主会话自身正在生成时才拦截重复发送。
  // 项目内其它会话（子会话或另一主会话）正在运行时不再阻塞，可同时执行。
  // 此处同时兜住回车路径（handleKeydown → handleSend）与携带 slashChips 绕过 canSend 的情况。
  if (isCurrentSessionPending.value) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  runWithContextLimitWarning(() => submitMainComposerMessage(slashChips));
}

async function runPresetAiTask(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return;
  if (isSessionPending(currentSession.value?.id)) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  closeProjectPresetTasks();
  await sendCurrentSessionMessage(trimmed);
}

async function runProjectPresetTask(
  projectId: string,
  taskOrId: ProjectPresetTask | string,
) {
  const task =
    typeof taskOrId === "string"
      ? (contextProject.value?.presetTasks?.find(
          (item) => item.id === taskOrId,
        ) ??
        projects.value
          .find((project) => project.id === projectId)
          ?.presetTasks?.find((item) => item.id === taskOrId))
      : taskOrId;
  if (!task) return;
  if (runningProjectPresetTaskId.value) return;

  const loadingToastId = toast.show(`预置任务执行中`, "success");

  if (task.type === "terminal_shell" || task.type === "multi_terminal") {
    runningProjectPresetTaskId.value = task.id;
    try {
      const result = await bridge.agent.runProjectPresetTask(
        projectId,
        task.id,
      );
      toast.show(
        result.ok ? "预置任务已执行" : result.message,
        result.ok ? "success" : "error",
      );
      if (result.sessionId) await openPresetTaskSession(result.sessionId);
    } catch (e) {
      toast.show(formatError(e), "error");
    } finally {
      runningProjectPresetTaskId.value = null;
      toast.dismiss(loadingToastId);
    }
    return;
  }

  projectPresetTasksProjectId.value = projectId;
  projectPresetTasksDirectRunMode.value = true;
  projectPresetTasksEditTaskId.value = null;
  showProjectPresetTasks.value = true;
  await nextTick();
  window.dispatchEvent(
    new CustomEvent("forge:run-project-preset-task", {
      detail: { projectId, taskId: task.id },
    }),
  );
}

async function handleGitCommitCommand(payload: GitCommitShortcutPayload) {
  const project = contextProject.value;
  if (!project) {
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }

  if (payload?.makeAiCommitToastId) {
    toast.dismiss(payload?.makeAiCommitToastId);
  }
  const commitToastId = toast.show(
    t("agent.gitCommitCommitting"),
    "info",
    30000,
  );
  try {
    const result = await bridge.agent.commitGitChanges(project.id, {
      message: payload.message,
      shouldPush: payload.shouldPush,
      branch:
        payload.branch === t("agent.gitCommitCurrentBranch")
          ? undefined
          : payload.branch,
      bypassHooks: payload.bypassHooks,
    });

    toast.dismiss(commitToastId);
    toast.show(
      result.pushed
        ? t("agent.gitCommitCommittedAndPushed", {
            commit: result.commit,
            branch: result.branch,
          })
        : t("agent.gitCommitCommitted", { commit: result.commit }),
      "success",
    );
    payload.resolve?.();
  } catch (e) {
    toast.show(formatError(e), "error");
    payload.reject?.(e);
  }
}

async function handleGenerateGitCommitMessage(
  payload: GitCommitGenerationOptions & {
    resolve: (message: string) => void;
    reject: (error?: unknown) => void;
  },
) {
  const project = contextProject.value;
  if (!project) {
    payload.reject();
    toast.show(t("agent.addProjectFirst"), "info");
    return;
  }

  try {
    const message = await bridge.agent.generateGitCommitMessage(
      project.id,
      currentSession.value?.id,
      {
        prefix: payload.prefix,
        language: payload.language,
      },
    );
    payload.resolve(message);
  } catch (e) {
    payload.reject(e);
    toast.show(formatError(e), "error");
  }
}

async function checkCurrentProjectGitRepository(projectId: string) {
  const requestId = ++currentProjectGitRepositoryRequestId;
  currentProjectGitRepository.value = null;
  if (!projectId) {
    parallelPanelOpen.value = false;
    parallelPanelRestoreBranch.value = "";
    return;
  }

  try {
    const result = await bridge.agent.checkGitTreeProject(projectId);
    if (requestId === currentProjectGitRepositoryRequestId) {
      currentProjectGitRepository.value = result.isRepo;
      if (!result.isRepo) {
        parallelPanelOpen.value = false;
        parallelPanelRestoreBranch.value = "";
      }
    }
  } catch {
    if (requestId === currentProjectGitRepositoryRequestId) {
      currentProjectGitRepository.value = false;
      parallelPanelOpen.value = false;
      parallelPanelRestoreBranch.value = "";
    }
  }
}

async function handleLoadGitBranches(options: { showLoading?: boolean } = {}) {
  const shouldShowLoading = Boolean(options.showLoading);
  if (shouldShowLoading && gitBranchActionLoading.value) return;
  const project = contextProject.value;
  if (!project) {
    gitCommitCurrentBranch.value = "";
    gitCommitBranches.value = [];
    gitCommitLocalBranches.value = [];
    return;
  }

  if (shouldShowLoading) gitBranchActionLoading.value = true;
  try {
    // 分支栏只展示「当前分支名 + 分支列表」，不需要派生基线；
    // 走 quick 接口可省掉遍历源分支全部祖先的基线推断（本项目链路上最慢的一步）。
    const result = await bridge.agent.listGitBranchesQuick(project.id);
    gitCommitCurrentBranch.value = result.current;
    gitCommitBranches.value = result.branches;
    gitCommitLocalBranches.value = result.localBranches ?? [];
  } catch (e) {
    gitCommitCurrentBranch.value = "";
    gitCommitBranches.value = [];
    gitCommitLocalBranches.value = [];
    if (shouldShowLoading) toast.show(formatError(e), "error");
  } finally {
    if (shouldShowLoading) gitBranchActionLoading.value = false;
  }
}

async function handleSwitchComposerGitBranch(branch: string) {
  const project = contextProject.value;
  const target = branch.trim();
  if (!project || !target || gitBranchActionLoading.value) return;
  gitBranchActionLoading.value = true;
  const loadingToastId = toast.show(`正在切换到 ${target}...`, "info", 30000);
  try {
    await bridge.agent.switchGitBranch(project.id, target);
    await handleLoadGitBranches();
    toast.show(`已切换到分支 ${target}`, "success");
  } catch (e) {
    toast.show(formatError(e), "error");
  } finally {
    toast.dismiss(loadingToastId);
    gitBranchActionLoading.value = false;
  }
}

async function handleCreateComposerGitBranch(
  branch: string,
  baseBranch?: string,
) {
  const project = contextProject.value;
  const target = branch.trim();
  if (!project || !target || gitBranchActionLoading.value) return;
  gitBranchActionLoading.value = true;
  const loadingToastId = toast.show(
    `正在创建并检出 ${target}...`,
    "info",
    30000,
  );
  try {
    await bridge.agent.switchGitBranch(
      project.id,
      target,
      baseBranch?.trim() || undefined,
    );
    await handleLoadGitBranches();
    toast.show(`已创建并检出分支 ${target}`, "success");
  } catch (e) {
    toast.show(formatError(e), "error");
  } finally {
    toast.dismiss(loadingToastId);
    gitBranchActionLoading.value = false;
  }
}

async function loadParallelLocalGitBranches() {
  const project = contextProject.value;
  if (!project) return;
  parallelLocalGitBranchesLoading.value = true;
  parallelGroupModalError.value = "";
  try {
    const result = await bridge.agent.listGitBranchesQuick(project.id);
    gitCommitCurrentBranch.value = result.current;
    gitCommitBranches.value = result.branches;
    gitCommitLocalBranches.value = result.localBranches ?? [];
    const localBranches = result.localBranches?.length
      ? result.localBranches
      : result.current
        ? [result.current]
        : [];
    parallelLocalGitBranches.value = Array.from(
      new Set(localBranches.filter(Boolean)),
    );
    if (!parallelGroupModalBaselineBranch.value) {
      parallelGroupModalBaselineBranch.value =
        result.current &&
        parallelLocalGitBranches.value.includes(result.current)
          ? result.current
          : (parallelLocalGitBranches.value[0] ?? "");
    }
  } catch (e) {
    parallelLocalGitBranches.value = [];
    parallelGroupModalBaselineBranch.value = "";
    parallelGroupModalError.value = formatError(e);
  } finally {
    parallelLocalGitBranchesLoading.value = false;
  }
}

async function handleStop() {
  const sessionId = currentSession.value?.id;
  if (!sessionId) return;
  // 发送后 stop 按钮可能已经渲染，但 parent pending 状态还没完全落稳；
  // 允许基于当前 sessionId 直接中止，避免首次快速点击被本地 pending 判断吞掉。
  requestedAbortSessionIds.add(sessionId);
  // 停止按钮点击后，先同步清掉前端 pending UI（包括“正在处理/等待下一步”卡片），
  // 后端中止结果异步返回时再做数据刷新，避免用户看到卡片继续挂着。
  clearMainPendingUi(sessionId);
  try {
    await bridge.agent.abortMessage(sessionId);
  } catch (e) {
    requestedAbortSessionIds.delete(sessionId);
    if (isAbortedError(e)) return;
    const message = formatError(e);
    setMainError(message);
    scheduleMainErrorAutoClose(message);
  }
}

async function handleFilesSelected(event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const files = inputEl.files;
  if (!files?.length) return;

  try {
    const picked = await readFilesAsAttachments(
      files,
      pendingAttachments.value.length,
    );
    pendingAttachments.value.push(...picked);
  } catch (e) {
    error.value = formatError(e);
  } finally {
    inputEl.value = "";
  }
}

function addSlashFileToMainChat(item: PendingAttachment) {
  if (isCurrentSessionPending.value) return;
  pendingAttachments.value = [...pendingAttachments.value, item];
  cacheCurrentMainComposerDraft();
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

function addSlashFileToSideChat(tabId: string, item: PendingAttachment) {
  const draft = sideChatDraft(tabId);
  if (draft.pending) return;
  draft.pendingAttachments = [...draft.pendingAttachments, item];
  void nextTick(() => {
    scrollActiveSideChatToBottomAfterRender(tabId);
  });
}

function addSlashFileToParallelChat(tabId: string, item: PendingAttachment) {
  const draft = sideChatDraft(tabId);
  if (draft.pending) return;
  draft.pendingAttachments = [...draft.pendingAttachments, item];
  void nextTick(() => {
    scrollParallelSideChatToBottom();
  });
}

function removePendingAttachment(id: string) {
  const index = pendingAttachments.value.findIndex((item) => item.id === id);
  if (index === -1) return;
  const [removed] = pendingAttachments.value.splice(index, 1);
  if (removed?.previewUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(removed.previewUrl);
  }
}

/** CLI 模式下底栏选中文件：作为待发送附件加入 CLI 输入 */
async function handleCliFilesSelected(event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const files = inputEl.files;
  if (!files?.length) return;
  try {
    const picked = await readFilesAsAttachments(
      files,
      cliPendingAttachments.value.length,
    );
    cliPendingAttachments.value.push(...picked);
  } catch (e) {
    error.value = formatError(e);
  } finally {
    inputEl.value = "";
  }
}

function removeCliAttachment(id: string) {
  const index = cliPendingAttachments.value.findIndex((item) => item.id === id);
  if (index === -1) return;
  const [removed] = cliPendingAttachments.value.splice(index, 1);
  if (removed?.previewUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(removed.previewUrl);
  }
}

/** CLI 模式下通过 slash 命令选中本地文件：作为附件加入 CLI 输入 */
function addCliSlashFile(item: PendingAttachment) {
  cliPendingAttachments.value = [...cliPendingAttachments.value, item];
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
    composerRef.value?.focusInput();
  });
}

function handleCliPaste(event: ClipboardEvent) {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return;
  const files = extractClipboardFiles(clipboardData);
  if (!files.length) return;
  event.preventDefault();
  void readFilesAsAttachments(files, cliPendingAttachments.value.length)
    .then((attachments) => {
      cliPendingAttachments.value.push(...attachments);
    })
    .catch((e) => toast.show(formatError(e), "error"));
}

function appendCliDraftText(current: string, addition: string) {
  return current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
}

function handleCliKeydown(event: KeyboardEvent) {
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  if (isImeCompositionKeydown(event)) return;
  event.preventDefault();
  void handleCliSend();
}

async function cliAttachmentPathLine(
  attachment: MessageAttachment,
): Promise<string> {
  // 本地文件附件优先输出本地路径；无路径时回退为文件名/说明。
  if (attachment.filePath) return attachment.filePath;
  // 图片附件通常来源于截图/粘贴，只在内存里持有 base64，没有本地路径。
  // 持久化到磁盘并回传完整路径，让系统级 agent（codex/claude）能真正访问到该图片。
  if (attachment.kind === "image" && attachment.data) {
    try {
      const saved = await bridge.app.saveMarkdownImage({
        name: attachment.name || "image.png",
        mimeType: attachment.mimeType || "image/png",
        data: attachment.data,
      });
      if (saved?.path) return saved.path;
    } catch {
      // 持久化失败时回退到文件名 / 说明。
    }
  }
  if (attachment.textContent) return attachment.textContent;
  return attachment.name;
}

async function buildCliPromptText(
  content: string,
  attachments: MessageAttachment[],
): Promise<string> {
  const lines: string[] = [];
  if (content.trim()) lines.push(content.trim());
  if (attachments.length) {
    const parts = await Promise.all(
      attachments.map((attachment) => cliAttachmentPathLine(attachment)),
    );
    lines.push(`以下文件作为本次任务的上下文：\n${parts.join("\n")}`);
  }
  return lines.join("\n");
}

/**
 * slash 标签 → CLI 提示词片段。
 *
 * Skill / MCP 在 CLI 里有对应指令，直接写成 `/skill`、`/mcp`；
 * 工作流、文档与会话是应用内数据，CLI 侧读不到，只能把用户引入的内容原样写进提示词。
 */
function slashChipsToCliParts(slashChips?: SlashChipMeta[]): string[] {
  const parts: string[] = [];
  for (const chip of slashChips ?? []) {
    if (chip.kind === "skill") {
      parts.push(`/skill ${chip.id}${chip.scope ? ` (${chip.scope})` : ""}`);
      continue;
    }
    if (chip.kind === "mcp") {
      parts.push(`/mcp ${chip.id} ${chip.label}`);
      continue;
    }
    if (chip.kind === "session") {
      // 会话记录同样是应用内数据：CLI 侧的模型读不到，只能整段写进提示词。
      // 项目信息已在快照正文的 header 里，这里只在快照缺失时补一段。
      const header = chip.content?.trim()
        ? [`[引入会话: ${chip.label} (${chip.id})]`]
        : [
            `[引入会话: ${chip.label} (${chip.id})]`,
            chip.projectName ? `所属项目：${chip.projectName}` : "",
            chip.projectRootPath ? `项目路径：${chip.projectRootPath}` : "",
            "[会话记录为空]",
          ];
      parts.push([...header, chip.content ?? ""].filter(Boolean).join("\n"));
      continue;
    }
    const label = chip.kind === "workflow" ? "引入工作流" : "引入文档";
    // 文档正文在 SQLite 里（工作区外），CLI 侧的模型同样读不到；
    // 把库位置与可直接执行的 sqlite3 命令一并给它，正文被省略时它还能自己回查。
    const storageLines =
      chip.kind === "document" && chip.storage?.displayDir && chip.storage.fileName
        ? [
            `存储位置（SQLite）：${chip.storage.displayDir}/${chip.storage.fileName}`,
            `读库命令：cd ${chip.storage.displayDir} && sqlite3 ${chip.storage.fileName} "SELECT content FROM documents WHERE id = '${chip.id.replace(/'/g, "''")}';"`,
          ]
        : [];
    parts.push(
      [`[${label}: ${chip.label} (${chip.id})]`, ...storageLines, chip.content ?? ""]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return parts;
}

/** CLI 模式发送：把所有额外能力（附件、常用提示词、slash 等）转化成纯文本提示词，写入 CLI 终端 */
function handleCliSend(slashChips?: SlashChipMeta[]) {
  const content = cliInput.value.trim();
  const attachments = toMessageAttachments(cliPendingAttachments.value);
  if (!content && !attachments.length && !slashChips?.length) return;
  // 显式内置工具指令：直接走当前项目内置能力兜底，不写入 CLI 终端。
  if (
    !attachments.length &&
    !slashChips?.length &&
    tryRouteCliBuiltinIntent(content)
  ) {
    cliInput.value = "";
    revokeAttachmentPreviews(cliPendingAttachments.value);
    cliPendingAttachments.value = [];
    return;
  }
  const parts: string[] = slashChipsToCliParts(slashChips);
  cliInput.value = "";
  revokeAttachmentPreviews(cliPendingAttachments.value);
  cliPendingAttachments.value = [];
  void buildCliPromptText(
    [content, ...parts].filter(Boolean).join("\n"),
    attachments,
  )
    .then((prompt) => cliMainPanelRef()?.writePrompt(prompt))
    .catch(
      () =>
        void cliMainPanelRef()?.writePrompt(
          [content, ...parts].filter(Boolean).join("\n"),
        ),
    );
}

/** 主会话 CLI 常驻面板 ref 收集器：与右侧终端一样按「会话」维度保存实例。 */
function setMainCliPanelRef(sessionId: string, el: unknown) {
  // 不要用 `instanceof CliAgentPanel`：.vue 单文件组件导入后是对象而非构造函数。
  mainCliPanelRefs.value[sessionId] =
    el !== null && typeof el === "object" && "writePrompt" in el
      ? (el as CliAgentPanelExpose)
      : null;
}

/** 取当前会话对应的主会话 CLI 面板（常驻面板按会话区分，不能再用单个 ref）。 */
function cliMainPanelRef(): CliAgentPanelExpose | null {
  const sessionId = currentSession.value?.id ?? "";
  if (!sessionId) return null;
  return mainCliPanelRefs.value[sessionId] ?? null;
}

/** 搜索引擎直达：把「联网搜索」当普通浏览器标签页打开百度搜索结果 */
function cliWebSearchUrl(query: string) {
  return `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`;
}

/** 打开右侧浏览器标签页并加载 URL（空 URL 仅打开一个标签页） */
function cliBuiltinOpenBrowser(url: string, title?: string) {
  projectSidePanelOpen.value = true;
  parallelPanelOpen.value = false;
  const tab = addProjectSideTab("browser", { title: title || "AI 浏览器" });
  if (!tab) return;
  if (url.trim()) loadBrowserTab(tab, url);
  else loadBrowserTab(tab, "https://www.baidu.com");
}

/** 打开右侧终端；若有命令则写入并执行 */
async function cliBuiltinOpenTerminal(command?: string) {
  projectSidePanelOpen.value = true;
  parallelPanelOpen.value = false;
  const tab = addProjectSideTab("terminal");
  if (!tab) return;
  activateProjectSideTab(tab);
  if (!command?.trim()) return;
  try {
    const panel = await waitForSidebar(() => terminalPanelByTabId(tab.id));
    await panel?.writeTerminal?.(command, true, 300);
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

/** 打开右侧子会话，并将提示词注入后发送 */
async function cliBuiltinOpenSubconversation(prompt: string) {
  projectSidePanelOpen.value = true;
  parallelPanelOpen.value = false;
  const tab = addProjectSideTab("side_chat");
  if (!tab) return;
  activateProjectSideTab(tab);
  const draft = sideChatDraft(tab.id);
  draft.input = prompt;
  await nextTick();
  await sendSideChatMessage(tab);
}

/** 打开右侧文件解析 / 代码编辑器（按工作区相对路径） */
function cliBuiltinOpenFileParser(path: string) {
  if (!contextProject.value) {
    toast.show(t("agent.selectSessionFirst"), "info");
    return;
  }
  requestOpenBuiltinCodeEditor({
    rootPath: contextProject.value.rootPath,
    filePath: path,
    line: undefined,
  });
}
/** 使用系统默认浏览器打开外部链接 */
async function cliBuiltinOpenExternal(url: string) {
  try {
    if (isElectronRuntime) {
      await bridge.app.openExternal(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

/**
 * 打开 CLI 历史记录查看器：由主进程 spawn 子进程执行 `npx -y claudecode-history-viewer`，
 * 就绪后在右侧浏览器标签页打开查看器地址（不占用 CLI 终端会话）。
 */
/** 「正在启动查看器」提示的展示时长（首次 npx 下载依赖可能较慢）。 */
const CLI_HISTORY_VIEWER_TOAST_MS = 120000;
let cliHistoryViewerOpening = false;
async function openCliHistoryViewer() {
  if (cliHistoryViewerOpening) return;
  if (!isElectronRuntime) {
    toast.show(t("agent.cliAgentHistoryUnavailable"), "info");
    return;
  }
  cliHistoryViewerOpening = true;
  // 首次运行 npx 需要下载依赖，给一个长驻提示，就绪/失败后再移除。
  const toastId = toast.show(
    t("agent.cliAgentHistoryStarting"),
    "info",
    CLI_HISTORY_VIEWER_TOAST_MS,
  );
  try {
    const result = await bridge.app.openCliHistoryViewer({
      cwd: contextProject.value?.rootPath,
      language: i18n.locale.value === "en" ? "en" : "zh",
    });
    if (!result?.ok || !result.url) {
      toast.dismiss(toastId);
      toast.show(result?.error || t("agent.cliAgentHistoryFailed"), "error");
      return;
    }
    // 在右侧浏览器标签页打开查看器（复用已打开的查看器标签页）。
    projectSidePanelOpen.value = true;
    parallelPanelOpen.value = false;
    // 历史记录展示在「项目侧边栏」中，与 Git 控制侧边栏互斥，避免两个右侧面板同时展开。
    closeGitControlForSidebarSwitch();
    const existing = projectSideTabs.value.find(
      (tab) => tab.type === "browser" && tab.url === result.url,
    );
    const tab =
      existing ??
      addProjectSideTab("browser", {
        title: t("agent.cliAgentHistory"),
        url: result.url,
      });
    if (!tab) {
      toast.show(result.error || t("agent.cliAgentHistoryFailed"), "error");
      return;
    }
    activateProjectSideTab(tab);
    if (!existing) loadBrowserTab(tab, result.url);
    toast.dismiss(toastId);
  } catch (e) {
    toast.dismiss(toastId);
    toast.show(formatError(e), "error");
  } finally {
    cliHistoryViewerOpening = false;
  }
}

const cliBuiltinToolHandlers: CliBuiltinToolHandlers = {
  openBrowser: cliBuiltinOpenBrowser,
  webSearch: (query) =>
    cliBuiltinOpenBrowser(cliWebSearchUrl(query), "联网搜索"),
  openTerminal: (command) => void cliBuiltinOpenTerminal(command),
  openSubconversation: (prompt) => void cliBuiltinOpenSubconversation(prompt),
  openFileParser: cliBuiltinOpenFileParser,
  openExternal: (url) => void cliBuiltinOpenExternal(url),
};

/**
 * CLI 模式下识别「内置工具指令」并走兜底。命中返回 true（输入不再写入终端），
 * 未命中返回 false，交给调用方照常写入 CLI 终端。
 * 只有当输入本身就是一条完整的工具指令时才兜底，避免误伤普通自然语言。
 */
function tryRouteCliBuiltinIntent(input: string): boolean {
  const result = routeCliToolIntent(input, cliBuiltinToolHandlers);
  if (!result.handled) return false;
  toast.show(`已通过内置能力执行：${result.intent?.kind ?? ""}`, "success");
  return true;
}

function openPendingImage(item: PendingAttachment) {
  if (item.kind !== "image") return;
  openImagePreview(imageItemFromAttachment(item));
}

function attachmentPreviewSrc(item: PendingAttachment) {
  if (item.previewUrl) return item.previewUrl;
  if (item.kind === "image") return `data:${item.mimeType};base64,${item.data}`;
  return "";
}

function sessionAttachmentViewerTab() {
  return (
    projectSideTabs.value.find(
      (tab) =>
        tab.type === "file_viewer" &&
        tab.title === SESSION_ATTACHMENT_VIEWER_TITLE,
    ) ?? null
  );
}

function openSessionAttachmentViewerTab() {
  if (!currentSession.value) return null;
  projectSidePanelOpen.value = true;
  const tab =
    sessionAttachmentViewerTab() ??
    addProjectSideTab("file_viewer", {
      title: SESSION_ATTACHMENT_VIEWER_TITLE,
    });
  if (!tab) return null;
  activateProjectSideTab(tab);
  return tab;
}

function openFileAttachment(item: MessageAttachment) {
  const tab = openSessionAttachmentViewerTab();
  if (!tab) return;
  const attachment = cloneMessageAttachments([item])[0];
  tab.fileViewerAttachment = attachment;
  // 本地工作区文件由 readProjectFileAttachment 注入 filePath；
  // 该路径必须一路保存到文件解析 Tab，浏览器打开时才能直接使用原文件。
  tab.fileViewerPath = attachment?.filePath || "";
  cacheCurrentProjectSideTabsState();
}

function pendingAttachmentType(item: PendingAttachment) {
  return attachmentFileType(item.name);
}

async function handlePaste(event: ClipboardEvent) {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return;

  const files = extractClipboardFiles(clipboardData);
  if (!files.length) return;

  event.preventDefault();
  try {
    const picked = await readFilesAsAttachments(
      files,
      pendingAttachments.value.length,
    );
    pendingAttachments.value.push(...picked);
  } catch (e) {
    error.value = formatError(e);
  }
}

function handleCompositionStart() {
  imeComposing.value = true;
}

function handleCompositionEnd() {
  imeComposing.value = false;
}

function isImeCompositionKeydown(event: KeyboardEvent) {
  return imeComposing.value || event.isComposing || event.keyCode === 229;
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (isImeCompositionKeydown(event)) return;
  event.preventDefault();
  void handleSend();
}

function requiredModelFields(model: ModelProfile) {
  const missing: string[] = [];
  if (!model.name.trim()) missing.push(t("agent.modelName"));
  if (!model.baseUrl.trim()) missing.push(t("agent.baseUrl"));
  if (!model.apiKey.trim()) missing.push(t("agent.apiKey"));
  if (!model.modelId.trim()) missing.push(t("agent.modelId"));
  return missing;
}

async function handleSaveConfig() {
  settingsError.value = "";
  settingsSuccess.value = "";

  if (!settingsDraft.value.models.length) {
    settingsError.value = t("agent.noModels");
    return;
  }

  const payload = normalizeSettingsDraft(toRaw(settingsDraft.value));
  for (const [index, model] of payload.models.entries()) {
    const missingFields = requiredModelFields(model);
    if (missingFields.length) {
      settingsError.value = t("agent.modelConfigValidationRequired", {
        index: index + 1,
        name: model.name.trim() || t("agent.unnamedModel"),
        fields: missingFields.join("、"),
      });
      return;
    }
    parseModelRequestParams(model);
  }

  savingConfig.value = true;
  try {
    await bridge.agent.saveConfig(payload);
    config.value = await bridge.agent.getConfig();
    settingsSuccess.value = t("agent.configSaved");
    setTimeout(() => {
      // showSettings.value = false;
      settingsSuccess.value = "";
    }, 600);
  } catch (e) {
    settingsError.value = formatError(e);
  } finally {
    savingConfig.value = false;
  }
}

async function openCodegraphDialog() {
  chatContextBarRef.value?.openCodegraphDialog();
}

async function openSettings(section?: SettingsSection) {
  // if (isCurrentConversationBusy.value) return;
  settingsError.value = "";
  settingsSuccess.value = "";
  settingsSection.value = section ?? "models";
  await loadConfig();
  settingsDraft.value = normalizeSettingsDraft(config.value);
  editingModelId.value =
    settingsDraft.value.activeModelId ||
    settingsDraft.value.models[0]?.id ||
    "";
  showSettings.value = true;
}

/**
 * 左侧快捷项：「定时任务 / SKILL / MCP / 重要数据」直接打开设置弹窗并切到对应 tab。
 * 与点「设置」后再手动切 tab 的最终状态一致，只是省掉了手动切换这一步。
 *
 * 当前会话正在生成时，这几个 tab 在设置弹窗里本身是禁用的
 * （见 AgentSettingsModal 的 isSectionDisabledWhileBusy），
 * 因此这里回退到默认的「模型配置」，保持与手动操作一致。
 * 例外是「重要数据」：它写独立文件、不回写本轮配置，回合进行中也允许打开。
 */
function requestOpenSettingsSection(
  section: "scheduledTasks" | "skills" | "mcpServices" | "dataRecords",
) {
  const busy = isCurrentConversationBusy.value;
  void openSettings(busy && section !== "dataRecords" ? undefined : section);
}

/**
 * 左侧快捷项：「插件市场」。
 *
 * 它是独立弹窗而不是设置里的一个 tab —— 市场面向「发现并安装」，与设置里的
 * 「管理已装」是两种场景，塞进设置会让人找不到入口。安装完成后仍以
 * 「查看已安装 Skill」回到设置的 skills tab，保持单一管理入口。
 */
function openPluginMarket() {
  showPluginMarket.value = true;
}

function closePluginMarket() {
  showPluginMarket.value = false;
}

/**
 * 插件市场安装 / 启停成功后的同步。
 *
 * 只需要重拉配置：enabledSkillIds 变了，system prompt、slash 菜单与设置里的
 * 全局 Skill 面板都从这一份配置派生。设置弹窗是用 v-if 渲染各 tab 的，
 * 用户切到「全局 Skill」时会重新挂载面板并各自拉一次列表，
 * 因此这里不必再去操作它内部的 ref。
 */
async function handlePluginMarketChanged() {
  await loadConfig();
  // MCP tab 安装 / 删除会改全局 MCP 配置：slash 菜单的 MCP 列表也从配置文件派生，
  // 一并刷新，避免装完还要等下一次切项目才看到。
  void loadSlashSkillMcpData();
}

/**
 * 「清除缓存」清空本地日志后，把渲染层里由运行日志派生出来的状态失效。
 *
 * 注意：本次清理只清日志，会话记录与归档记录被保留，因此**不能**清空
 * 会话列表 / 详情缓存 / 侧栏缓存，也不能卸载终端与子会话面板 ——
 * 否则界面会把仍在磁盘上的会话「抹掉」，与实际情况不一致。
 *
 * 需要丢弃的只有「由运行日志派生」的临时状态：流缓冲、逐消息的工作过程展开、
 * 本轮回合的文件变更与 token 用量；它们下次打开会话时会从磁盘重新读取。
 */
function handleCacheCleared() {
  mainSessionStreams.clear();
  sideChatStreams.clear();
  turnFileChanges.value = [];
  workProcessExpanded.value = {};
  currentRoundTokenUsage.value = undefined;
}

async function openSearchSettings() {
  await openSettings();
}

function handleInitImported(nextConfig: AgentConfig) {
  config.value = nextConfig;
}

async function openSessionFromHistory(sessionId: string) {
  showSettings.value = false;
  await selectSession(sessionId);
}

/**
 * 「从其它模块跳过来打开某个会话」（目前入口是需求管理的会话绑定）。
 *
 * 与左侧点会话的区别只有一处：目标会话可能属于**当前未激活的项目**。
 * `selectSession` 内部读到 meta 后会 `ensureSessionsForProject(meta.projectId)` 并
 * 把 `activeProjectId` 切过去，但它要求这条会话的 meta 已经在 `sessions.value` 里 ——
 * 未加载过的项目列表里没有它，所以这里先把目标项目拉起来。
 *
 * 乐观路径：目标项目恰好是当前项目时，会话列表已经在手上，直接选中即可，
 * 不必多跑一次 listSessions（那会让左侧列表闪一下）。
 */
async function openSessionFromRequirement(target: PendingAgentSessionTarget) {
  const sessionId = target.sessionId;
  if (!sessionId) return;
  const projectId = target.projectId;
  error.value = "";
  try {
    if (projectId && projectId !== activeProjectId.value) {
      activeProjectId.value = projectId;
      void bridge.agent.setActiveProject(projectId);
      await loadSessionsForProject(projectId);
    }
    /*
     * 会话不在列表里时补一次强制刷新，而不是直接放弃：
     *  - 列表可能是缓存结果（该项目先前已加载过，之后在别的窗口里新建了会话）；
     *  - 也可能是刚被归档 —— 归档会话不在 listSessions 里，force 之后仍然找不到，
     *    这时确实不该硬打开它（详情里那条本来也是只读的），直接返回即可。
     */
    if (projectId && !sessions.value.some((item) => item.id === sessionId)) {
      await loadSessionsForProject(projectId, { force: true });
    }
    if (!sessions.value.some((item) => item.id === sessionId)) return;
    await selectSession(sessionId);
    await nextTick();
    projectSidebarRef.value?.revealSession(sessionId, "auto");
  } catch (e) {
    error.value = formatError(e);
  }
}

function handleOpenAgentSessionEvent(event: Event) {
  const detail = (event as CustomEvent<PendingAgentSessionTarget>).detail;
  if (!detail?.sessionId) return;
  // 事件与挂起目标只消费一次：这里保留挂起值给「组件尚未挂载」那一路用，
  // 已挂载（当前路径）时直接取走，避免下次挂载重复打开。
  takePendingAgentSessionTarget();
  void openSessionFromRequirement(detail);
}

function openProjectSettings(projectId: string) {
  // 项目维度：只有该项目自身存在进行中的 session 才拦截，其它项目隔离。
  if (isProjectBusy(projectId)) return;
  projectSkillsProjectId.value = projectId;
  showProjectSkills.value = true;
}

function openProjectPresetTasks(projectId: string) {
  projectPresetTasksDirectRunMode.value = false;
  projectPresetTasksEditTaskId.value = null;
  projectPresetTasksProjectId.value = projectId;
  showProjectPresetTasks.value = true;
}

function editProjectPresetTask(projectId: string, task: ProjectPresetTask) {
  projectPresetTasksDirectRunMode.value = false;
  projectPresetTasksEditTaskId.value = task.id;
  projectPresetTasksProjectId.value = projectId;
  showProjectPresetTasks.value = true;
}

function closeProjectSkills() {
  showProjectSkills.value = false;
  projectSkillsProjectId.value = null;
}

function closeProjectPresetTasks() {
  showProjectPresetTasks.value = false;
  projectPresetTasksProjectId.value = null;
  projectPresetTasksDirectRunMode.value = false;
  projectPresetTasksEditTaskId.value = null;
}

function toggleProjectSidePanel() {
  const nextOpen = !projectSidePanelOpen.value;
  projectSidePanelOpen.value = nextOpen;
  if (nextOpen) {
    gitControlPanelOpen.value = false;
    parallelPanelOpen.value = false;
    resetSideChatComposerHeights();
    const tab = activeProjectSideTab.value;
    if (tab?.type === "side_chat") {
      scrollActiveSideChatToBottom(tab.id, { force: true });
    }
  }
}

function openProjectCodeEditor() {
  if (!currentSession.value) {
    toast.show(t("agent.selectSessionFirst"), "info");
    return;
  }
  projectSidePanelOpen.value = true;
  gitControlPanelOpen.value = false;
  parallelPanelOpen.value = false;
  const existing = projectSideTabs.value.find(
    (tab) => tab.type === "code_editor",
  );
  const tab = existing ?? addProjectSideTab("code_editor");
  if (!tab) return;
  activateProjectSideTab(tab);
  cacheCurrentProjectSideTabsState();
}

function openGitControl() {
  if (!contextProject.value) return;
  // toggle：再点一次 Git 控制按钮则关闭当前侧边栏
  if (gitControlPanelOpen.value) {
    gitControlPanelOpen.value = false;
    return;
  }
  projectSidePanelOpen.value = false;
  parallelPanelOpen.value = false;
  gitControlPanelOpen.value = true;
}

function closeGitControl() {
  gitControlPanelOpen.value = false;
}

// Git 控制侧边栏与「代码编辑器 / 多需求串行 / 侧栏(+面板)」互斥：
// 打开任一其它侧边栏时，统一关闭 Git 控制侧边栏。
function closeGitControlForSidebarSwitch() {
  gitControlPanelOpen.value = false;
}

// 在"内置侧边栏代码编辑器"中打开指定文件（可选定位到行）。
// 供 DiffView / GitTreePanel / 聊天选区菜单等调用 requestOpenBuiltinCodeEditor 后消费。
const codeEditorOpenTarget = ref<BuiltinCodeEditorTarget | null>(null);

function openBuiltinCodeEditorWithTarget(
  target: BuiltinCodeEditorTarget | null,
) {
  if (!target) return;
  if (!currentSession.value) return;
  // 确保 rootPath 与当前会话项目对齐（Git-tree 区传来的路径可能来自另一个项目）。
  codeEditorOpenTarget.value = target;
  projectSidePanelOpen.value = true;
  gitControlPanelOpen.value = false;
  parallelPanelOpen.value = false;
  const existing = projectSideTabs.value.find(
    (tab) => tab.type === "code_editor",
  );
  const tab = existing ?? addProjectSideTab("code_editor");
  if (!tab) return;
  activateProjectSideTab(tab);
  cacheCurrentProjectSideTabsState();
}

// 消费来自任意组件的"内置代码编辑器打开请求"。
// 若当前已有会话则直接打开；否则等待会话就绪后再消费（保留在上层代理中）。
function consumeBuiltinCodeEditorRequest(
  target: BuiltinCodeEditorTarget | null,
) {
  if (!target) return;
  openBuiltinCodeEditorWithTarget(target);
}

function handleBuiltinCodeEditorOpenEvent(
  target: BuiltinCodeEditorTarget | null,
) {
  // 事件可能来自 Git-tree 区（App.vue 会切回 Agent 区）。
  consumeBuiltinCodeEditorRequest(target);
}

// 稳定的窗口事件处理器（供 add/removeEventListener 复用）。
function onBuiltinCodeEditorWindowOpen(event: Event) {
  const target =
    (event as CustomEvent<BuiltinCodeEditorTarget | null>).detail ?? null;
  // 优先读取 pending 目标（事件与 takePending 竞争），确保后续 ProjectCodeEditor 能拿到。
  const pending = takePendingBuiltinCodeEditorTarget();
  handleBuiltinCodeEditorOpenEvent(pending ?? target);
}

async function toggleParallelPanel() {
  if (currentProjectGitRepository.value !== true || parallelPanelOpening.value)
    return;

  // 默认不选中需求
  selectedParallelRequirementId.value = "";

  const project = contextProject.value;
  if (parallelPanelOpen.value) {
    parallelPanelOpening.value = true;

    if (project) {
      try {
        // 只需当前分支名做干净度校验，无需基线推断。
        const branchResult = await bridge.agent.listGitBranchesQuick(
          project.id,
        );
        const currentBranch = branchResult.current.trim();
        if (currentBranch) {
          const cleanResult = await bridge.agent.checkGitBranchClean(
            project.id,
            currentBranch,
          );
          if (!cleanResult.clean) {
            toast.show(
              `当前「${currentBranch}」分支必须是干净的，请提交「${currentBranch}」分支之后再关闭当前模块。`,
              "info",
            );
            parallelPanelOpening.value = false;
            return;
          }
        }
      } catch (e) {
        toast.show(formatError(e), "error");
        parallelPanelOpening.value = false;
        return;
      }
    }

    parallelPanelOpen.value = false;
    projectSidePanelOpen.value = false;
    void loadParallelRequirements();
    const restoreBranch = parallelPanelRestoreBranch.value;
    parallelPanelRestoreBranch.value = "";
    if (project && restoreBranch) {
      try {
        await bridge.agent.switchGitBranch(project.id, restoreBranch);
      } catch (e) {
        toast.show(formatError(e), "error");
      }
    }
    parallelPanelOpening.value = false;
  } else {
    parallelPanelRestoreBranch.value = "";
    parallelPanelOpening.value = true;
    try {
      if (project) {
        // 只需当前分支名与本地分支列表（用于恢复分支），无需基线推断。
        const result = await bridge.agent.listGitBranchesQuick(project.id);
        const currentBranch = result.current.trim();
        if (currentBranch) {
          const cleanResult = await bridge.agent.checkGitBranchClean(
            project.id,
            currentBranch,
          );
          if (!cleanResult.clean) {
            toast.show(
              `当前「${currentBranch}」分支必须是干净的，请提交 commit 之后再继续。`,
              "info",
            );
            return;
          }
        }
        parallelPanelRestoreBranch.value =
          currentBranch && result.localBranches?.includes(currentBranch)
            ? currentBranch
            : "";
      }
      // 打开多需求串行时，关闭 Git 控制侧边栏（互斥）。
      closeGitControlForSidebarSwitch();
      parallelPanelOpen.value = true;
    } catch (e) {
      toast.show(formatError(e), "error");
    } finally {
      parallelPanelOpening.value = false;
    }
  }
}

/**
 * 多需求隔离串行侧边栏打开时，点击左侧锁定区域关闭当前侧边栏。
 * 队列运行中不允许关闭，避免打断正在执行的多需求隔离串行。
 */
function handleParallelLeftLockClick() {
  if (!parallelPanelOpen.value) return;
  if (isParallelRequirementQueueRunning.value) {
    toast.show("多需求隔离串行运行中，暂不可关闭当前模块。", "info");
    return;
  }
  void toggleParallelPanel();
}

function createParallelTimestamp() {
  return new Date().toISOString();
}

async function loadParallelRequirements(
  projectId = contextProject.value?.id ?? "",
) {
  if (!projectId || !isIpcAvailable()) return;
  parallelRequirementsLoading.value = true;
  parallelRequirementsError.value = "";
  try {
    const data = await bridge.agent.getParallelRequirements(projectId);
    const normalized = normalizeParallelRequirementGroups(data.groups);
    parallelRequirementGroups.value = normalized.groups;
    if (normalized.changed) {
      void persistParallelRequirements();
    }
    if (
      !normalized.groups.some((group) =>
        group.items.some(
          (item) => item.id === selectedParallelRequirementId.value,
        ),
      )
    ) {
      selectedParallelRequirementId.value = "";
      parallelRequirementContentDraft.value = "";
    } else {
      syncParallelRequirementContentDraft();
    }
    const nextDrafts: Record<string, string> = {};
    for (const group of data.groups)
      nextDrafts[group.id] = parallelItemDrafts.value[group.id] ?? "";
    parallelItemDrafts.value = nextDrafts;
  } catch (e) {
    parallelRequirementsError.value = formatError(e);
  } finally {
    parallelRequirementsLoading.value = false;
  }
}

async function persistParallelRequirements() {
  const projectId = contextProject.value?.id;
  if (!projectId || !isIpcAvailable()) return;
  parallelRequirementsSaving.value = true;
  parallelRequirementsError.value = "";
  try {
    // IPC 不能传 Vue reactive proxy，否则会触发 “An object could not be cloned.”
    // structuredClone 对 Vue proxy 也会失败，因此只用 JSON 序列化后的普通对象。
    const payload = JSON.parse(
      JSON.stringify({
        groups: parallelRequirementGroups.value,
        updatedAt: createParallelTimestamp(),
      }),
    );
    const data = await bridge.agent.saveParallelRequirements(
      projectId,
      payload,
    );
    parallelRequirementGroups.value = data.groups;
  } catch (e) {
    parallelRequirementsError.value = formatError(e);
  } finally {
    parallelRequirementsSaving.value = false;
  }
}

function parallelChineseNumber(index: number) {
  const numerals = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  if (index >= 1 && index <= 10) return numerals[index - 1];
  if (index > 10 && index < 20) return `十${numerals[index - 11]}`;
  if (index >= 20 && index < 100) {
    const tens = Math.floor(index / 10);
    const ones = index % 10;
    return `${numerals[tens - 1]}十${ones ? numerals[ones - 1] : ""}`;
  }
  return String(index);
}

function nextParallelRequirementGroupTitle() {
  return `需求组${parallelChineseNumber(parallelRequirementGroups.value.length + 1)}`;
}

function nextParallelRequirementItemTitle(group: ParallelRequirementGroup) {
  return `需求${parallelChineseNumber(group.items.length + 1)}`;
}

function sanitizeParallelBranchSegment(value: string) {
  const normalized = value
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[./-]+|[./-]+$/g, "")
    .slice(0, 48);
  return normalized || `req-${Date.now().toString(36)}`;
}

function createFallbackTargetBranch(title: string) {
  return `/8ForgeCache/${sanitizeParallelBranchSegment(title)}`;
}

function normalizeParallelTargetBranch(value: string, title: string) {
  const trimmed = value.trim();
  if (!trimmed) return createFallbackTargetBranch(title);
  const normalized = trimmed.startsWith("/8ForgeCache/")
    ? trimmed
    : `/8ForgeCache/${trimmed.replace(/^\/+/, "")}`;
  return normalized.replace(/\/+/g, "/");
}

async function generateParallelRequirementTargetBranch(title: string) {
  const projectId = contextProject.value?.id;
  const name = title.trim();
  if (!projectId || !name) {
    parallelRequirementModalTargetBranch.value = name
      ? createFallbackTargetBranch(name)
      : "";
    return;
  }
  parallelRequirementModalGeneratingBranch.value = true;
  parallelRequirementModalError.value = "";
  try {
    const existingBranches = [
      ...parallelRequirementGroups.value.flatMap((group) =>
        group.items.map((item) => item.targetBranch ?? ""),
      ),
      ...parallelLocalGitBranches.value,
      ...gitCommitBranches.value,
    ].filter(Boolean);
    const generated = await bridge.agent.generateBranchName(projectId, {
      title: name,
      existingBranches,
    });
    parallelRequirementModalTargetBranch.value = normalizeParallelTargetBranch(
      generated,
      name,
    );
  } catch (e) {
    parallelRequirementModalTargetBranch.value =
      createFallbackTargetBranch(name);
    parallelRequirementModalError.value = `AI 生成目标分支失败，已使用本地规则生成：${formatError(e)}`;
  } finally {
    parallelRequirementModalGeneratingBranch.value = false;
  }
}

function openParallelRequirementModal(groupId: string) {
  if (isParallelRequirementQueueRunning.value) return;
  const targetGroup = parallelRequirementGroups.value.find(
    (group) => group.id === groupId,
  );
  if (!targetGroup) return;
  const title =
    parallelItemDrafts.value[groupId]?.trim() ||
    nextParallelRequirementItemTitle(targetGroup);
  parallelRequirementModalGroupId.value = groupId;
  parallelRequirementModalEditingId.value = "";
  parallelRequirementModalName.value = title;
  parallelRequirementModalTargetBranch.value = "";
  parallelRequirementModalError.value = "";
  parallelRequirementModalOpen.value = true;
  void generateParallelRequirementTargetBranch(title);
}

function openEditParallelRequirementModal(itemId: string, event?: Event) {
  event?.stopPropagation();
  if (isParallelRequirementQueueRunning.value) return;
  const entry = parallelRequirementGroups.value
    .flatMap((group) => group.items.map((item) => ({ group, item })))
    .find(({ item }) => item.id === itemId);
  if (!entry || isParallelRequirementCompleted(entry.item)) return;
  parallelRequirementModalGroupId.value = entry.group.id;
  parallelRequirementModalEditingId.value = itemId;
  parallelRequirementModalName.value = entry.item.title;
  parallelRequirementModalTargetBranch.value =
    entry.item.targetBranch ?? createFallbackTargetBranch(entry.item.title);
  parallelRequirementModalError.value = "";
  parallelRequirementModalOpen.value = true;
  cancelEditParallelRequirement();
}

function closeParallelRequirementModal() {
  if (isParallelRequirementQueueRunning.value) return;
  if (
    parallelRequirementsSaving.value ||
    parallelRequirementModalGeneratingBranch.value
  )
    return;
  parallelRequirementModalOpen.value = false;
  parallelRequirementModalGroupId.value = "";
  parallelRequirementModalEditingId.value = "";
  parallelRequirementModalName.value = "";
  parallelRequirementModalTargetBranch.value = "";
  parallelRequirementModalError.value = "";
}

function refreshParallelRequirementTargetBranch() {
  if (isParallelRequirementQueueRunning.value) return;
  void generateParallelRequirementTargetBranch(
    parallelRequirementModalName.value,
  );
}

function openParallelRequirementGroupModal() {
  if (isParallelRequirementQueueRunning.value) return;
  parallelGroupModalName.value =
    parallelGroupDraft.value.trim() || nextParallelRequirementGroupTitle();
  parallelGroupModalBaselineBranch.value = gitCommitCurrentBranch.value || "";
  parallelGroupModalError.value = "";
  parallelGroupModalOpen.value = true;
  void loadParallelLocalGitBranches();
}

function closeParallelRequirementGroupModal() {
  if (isParallelRequirementQueueRunning.value) return;
  if (parallelRequirementsSaving.value) return;
  parallelGroupModalOpen.value = false;
  parallelGroupModalError.value = "";
}

async function addParallelRequirementGroup() {
  if (isParallelRequirementQueueRunning.value) return;
  if (!parallelGroupModalOpen.value) {
    openParallelRequirementGroupModal();
    return;
  }
  const title =
    parallelGroupModalName.value.trim() || nextParallelRequirementGroupTitle();
  const baselineBranch = parallelGroupModalBaselineBranch.value.trim();
  if (!baselineBranch) {
    parallelGroupModalError.value = "请选择基线分支";
    return;
  }
  const timestamp = createParallelTimestamp();
  const group: ParallelRequirementGroup = {
    id: crypto.randomUUID(),
    title,
    baselineBranch,
    items: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  parallelRequirementGroups.value = [...parallelRequirementGroups.value, group];
  parallelItemDrafts.value = { ...parallelItemDrafts.value, [group.id]: "" };
  parallelGroupDraft.value = "";
  parallelGroupModalOpen.value = false;
  await persistParallelRequirements();
}

async function addParallelRequirementItem(groupId?: string) {
  if (isParallelRequirementQueueRunning.value) return;
  if (!parallelRequirementModalOpen.value) {
    if (groupId) openParallelRequirementModal(groupId);
    return;
  }
  const targetGroupId = groupId ?? parallelRequirementModalGroupId.value;
  const targetGroup = parallelRequirementGroups.value.find(
    (group) => group.id === targetGroupId,
  );
  if (!targetGroup) return;
  const title =
    parallelRequirementModalName.value.trim() ||
    nextParallelRequirementItemTitle(targetGroup);
  const targetBranch = normalizeParallelTargetBranch(
    parallelRequirementModalTargetBranch.value,
    title,
  );
  if (!targetBranch) {
    parallelRequirementModalError.value = "请填写目标分支";
    return;
  }
  const timestamp = createParallelTimestamp();
  const editingId = parallelRequirementModalEditingId.value;

  if (editingId) {
    let changed = false;
    parallelRequirementGroups.value = parallelRequirementGroups.value.map(
      (group) => {
        const hasItem = group.items.some((item) => item.id === editingId);
        if (!hasItem) return group;
        const items = group.items.map((item) => {
          if (item.id !== editingId) return item;
          if (
            item.title === title &&
            (item.targetBranch ?? "") === targetBranch
          )
            return item;
          changed = true;
          return { ...item, title, targetBranch, updatedAt: timestamp };
        });
        return changed
          ? { ...group, items, updatedAt: timestamp }
          : { ...group, items };
      },
    );
    selectedParallelRequirementId.value = editingId;
    parallelActiveTab.value = "requirements";
    closeParallelRequirementModal();
    if (changed) await persistParallelRequirements();

    const project = contextProject.value;
    if (project) {
      try {
        await bridge.agent.switchGitBranch(
          project.id,
          targetBranch,
          targetGroup.baselineBranch,
        );
      } catch (e) {
        toast.show(formatError(e), "error");
      }
    }
    return;
  }

  const nextItem = {
    id: crypto.randomUUID(),
    title,
    status: "pending" as const,
    targetBranch,
    content: "",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  parallelRequirementGroups.value = parallelRequirementGroups.value.map(
    (group) =>
      group.id === targetGroupId
        ? {
            ...group,
            updatedAt: timestamp,
            items: [...group.items, nextItem],
          }
        : group,
  );
  selectedParallelRequirementId.value = nextItem.id;
  parallelActiveTab.value = "requirements";
  parallelRequirementContentDraft.value = "";
  parallelItemDrafts.value = {
    ...parallelItemDrafts.value,
    [targetGroupId]: "",
  };
  closeParallelRequirementModal();
  await persistParallelRequirements();

  const project = contextProject.value;
  if (project) {
    try {
      await bridge.agent.switchGitBranch(
        project.id,
        targetBranch,
        targetGroup.baselineBranch,
      );
    } catch (e) {
      toast.show(formatError(e), "error");
    }
  }
}

function cloneMessageAttachments(
  attachments: MessageAttachment[] = [],
): MessageAttachment[] {
  return attachments.map((attachment) => ({
    id: attachment.id,
    kind: attachment.kind,
    name: attachment.name,
    mimeType: attachment.mimeType,
    data: attachment.data,
    textContent: attachment.textContent,
    filePath: attachment.filePath,
    rootPath: attachment.rootPath,
    size: attachment.size,
  }));
}

function parallelRequirementCommitMessage(
  item: ParallelRequirementGroup["items"][number],
) {
  const title = item.title.trim() || "需求";
  return `feat: ${title}`;
}

async function commitParallelRequirementTargetBranch(
  projectId: string,
  item: ParallelRequirementGroup["items"][number],
) {
  const targetBranch = item.targetBranch?.trim();
  if (!targetBranch) return;

  try {
    const result = await bridge.agent.commitGitChanges(projectId, {
      message: parallelRequirementCommitMessage(item),
      shouldPush: false,
      branch: targetBranch,
      bypassHooks: false,
    });
    toast.show(`需求「${item.title}」已自动提交：${result.commit}`, "success");
  } catch (e) {
    const message = formatError(e);
    if (
      unwrapErrorMessage(message) === AgentErrors.NO_GIT_CHANGES ||
      message === t("agent.errors.noGitChanges")
    ) {
      toast.show(`需求「${item.title}」没有 Git 改动，已跳过提交`, "info");
      return;
    }
    throw e;
  }
}

function cloneMessageAttachmentsAsPending(
  attachments = selectedParallelRequirement.value?.item.attachments ?? [],
): PendingAttachment[] {
  return cloneMessageAttachments(attachments).map((attachment) => ({
    ...attachment,
    previewUrl:
      attachment.kind === "image"
        ? `data:${attachment.mimeType};base64,${attachment.data}`
        : undefined,
  }));
}

function syncParallelRequirementContentDraft() {
  parallelRequirementContentDraft.value =
    selectedParallelRequirement.value?.item.content ?? "";
  parallelRequirementAttachmentsDraft.value =
    cloneMessageAttachmentsAsPending();
}

function syncSelectedParallelChildSessionDraft() {
  const selected = selectedParallelRequirement.value;
  if (!selected) return;
  const tabId = parallelRequirementSideChatTabId(selected.item.id);
  const draft = sideChatDraft(tabId);
  // 不能整体替换 draft 对象。
  // 隔离子会话发送过程中，persistParallelRequirements 会更新 selected.item.parallelChildSession，
  // 从而触发这里。如果整体替换，会把正在使用的 draft 引用断开，finally 里设置 pending=false
  // 会落到旧对象上，界面继续读新对象的 pending=true，看起来就会一直“正在思考”。
  draft.session = selected.item.parallelChildSession ?? draft.session;
  if (!draft.pending) {
    draft.currentRoundTokenUsage = undefined;
  }
}

async function selectParallelRequirement(itemId: string) {
  if (isParallelRequirementQueueRunning.value) return;
  const target = parallelRequirementGroups.value
    .flatMap((group) => group.items)
    .find((item) => item.id === itemId);
  if (!target || isParallelRequirementCompleted(target)) return;

  selectedParallelRequirementId.value = itemId;
  parallelActiveTab.value = "requirements";
  cancelEditParallelRequirement();
  syncParallelRequirementContentDraft();
  syncSelectedParallelChildSessionDraft();

  const selected = selectedParallelRequirement.value;
  const project = contextProject.value;
  const targetBranch = selected?.item.targetBranch?.trim();
  if (!project || !selected || !targetBranch) return;
  try {
    await bridge.agent.switchGitBranch(
      project.id,
      targetBranch,
      selected.group.baselineBranch,
    );
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function startEditParallelRequirement(
  itemId: string,
  _title: string,
  event?: Event,
) {
  openEditParallelRequirementModal(itemId, event);
}

function cancelEditParallelRequirement() {
  editingParallelRequirementId.value = "";
  editingParallelRequirementTitle.value = "";
}

async function commitEditParallelRequirement(itemId: string) {
  if (isParallelRequirementQueueRunning.value) return;
  if (editingParallelRequirementId.value !== itemId) return;
  const nextTitle = editingParallelRequirementTitle.value.trim();
  cancelEditParallelRequirement();
  if (!nextTitle) return;
  const timestamp = createParallelTimestamp();
  let changed = false;
  parallelRequirementGroups.value = parallelRequirementGroups.value.map(
    (group) => {
      const items = group.items.map((item) => {
        if (item.id !== itemId || item.title === nextTitle) return item;
        changed = true;
        return { ...item, title: nextTitle, updatedAt: timestamp };
      });
      return changed && group.items.some((item) => item.id === itemId)
        ? { ...group, items, updatedAt: timestamp }
        : { ...group, items };
    },
  );
  if (changed) await persistParallelRequirements();
}

async function openCompleteParallelRequirementConfirm(
  itemId: string,
  event?: Event,
) {
  event?.stopPropagation();
  if (
    isParallelRequirementQueueRunning.value ||
    completingParallelRequirementId.value ||
    deletingParallelRequirementId.value
  )
    return;

  completingParallelRequirementId.value = itemId;
  try {
    const isClean =
      await ensureCurrentGitBranchCleanForParallelAction("完成需求");
    if (!isClean) return;

    const selectedEntry = parallelRequirementGroups.value
      .flatMap((group) => group.items.map((item) => ({ group, item })))
      .find((entry) => entry.item.id === itemId);
    const selected = selectedEntry?.item;
    if (!selected || isParallelRequirementCompleted(selected)) return;
    pendingCompleteParallelRequirementId.value = itemId;
    pendingCompleteParallelRequirementTitle.value = selected.title;
    pendingCompleteParallelRequirementBranch.value =
      selected.targetBranch || "未设置";
  } finally {
    completingParallelRequirementId.value = "";
  }
}

function cancelCompleteParallelRequirement(force = false) {
  if (completingParallelRequirementId.value && !force) return;
  pendingCompleteParallelRequirementId.value = "";
  pendingCompleteParallelRequirementTitle.value = "";
  pendingCompleteParallelRequirementBranch.value = "";
}

async function confirmCompleteParallelRequirement() {
  const itemId = pendingCompleteParallelRequirementId.value;
  if (
    !itemId ||
    isParallelRequirementQueueRunning.value ||
    completingParallelRequirementId.value
  )
    return;
  const selectedEntry = parallelRequirementGroups.value
    .flatMap((group) => group.items.map((item) => ({ group, item })))
    .find((entry) => entry.item.id === itemId);
  const selected = selectedEntry?.item;
  if (!selected || isParallelRequirementCompleted(selected)) {
    cancelCompleteParallelRequirement();
    return;
  }

  completingParallelRequirementId.value = itemId;
  try {
    const projectId = contextProject.value?.id;
    const targetBranch = selected.targetBranch?.trim();
    const baselineBranch = selectedEntry.group.baselineBranch?.trim();
    if (projectId && targetBranch) {
      try {
        // 删除分支前先切回基线分支，避免当前正停留在 targetBranch 时 git 无法删除当前分支。
        if (baselineBranch) {
          await bridge.agent.switchGitBranch(projectId, baselineBranch);
        }
        await bridge.agent.deleteGitBranch(projectId, {
          branch: targetBranch,
          force: true,
          deleteRemote: false,
        });
      } catch (e) {
        toast.show(formatError(e), "error");
        return;
      }
    }

    const timestamp = createParallelTimestamp();
    parallelRequirementGroups.value = parallelRequirementGroups.value.map(
      (group) => {
        const hasItem = group.items.some((item) => item.id === itemId);
        if (!hasItem) return group;
        return {
          ...group,
          updatedAt: timestamp,
          items: group.items.map((item) =>
            item.id === itemId
              ? {
                  ...item,
                  status: "completed",
                  completedAt: timestamp,
                  updatedAt: timestamp,
                }
              : item,
          ),
        };
      },
    );
    await persistParallelRequirements();
    toast.show(`需求「${selected.title}」已完成`, "success");
    cancelCompleteParallelRequirement(true);
  } finally {
    completingParallelRequirementId.value = "";
  }
}

async function openDeleteParallelRequirementConfirm(
  itemId: string,
  event?: Event,
) {
  event?.stopPropagation();
  if (
    isParallelRequirementQueueRunning.value ||
    deletingParallelRequirementId.value ||
    completingParallelRequirementId.value
  )
    return;

  deletingParallelRequirementId.value = itemId;
  try {
    const isClean =
      await ensureCurrentGitBranchCleanForParallelAction("删除需求");
    if (!isClean) return;

    const selectedEntry = parallelRequirementGroups.value
      .flatMap((group) => group.items.map((item) => ({ group, item })))
      .find((entry) => entry.item.id === itemId);
    const selected = selectedEntry?.item;
    if (!selected) return;
    pendingDeleteParallelRequirementId.value = itemId;
    pendingDeleteParallelRequirementTitle.value = selected.title;
    pendingDeleteParallelRequirementBranch.value =
      selected.targetBranch || "未设置";
  } finally {
    deletingParallelRequirementId.value = "";
  }
}

function cancelDeleteParallelRequirement(force = false) {
  if (deletingParallelRequirementId.value && !force) return;
  pendingDeleteParallelRequirementId.value = "";
  pendingDeleteParallelRequirementTitle.value = "";
  pendingDeleteParallelRequirementBranch.value = "";
}

async function confirmDeleteParallelRequirement() {
  const itemId = pendingDeleteParallelRequirementId.value;
  if (
    !itemId ||
    isParallelRequirementQueueRunning.value ||
    deletingParallelRequirementId.value
  )
    return;
  deletingParallelRequirementId.value = itemId;
  try {
    const selectedEntry = parallelRequirementGroups.value
      .flatMap((group) => group.items.map((item) => ({ group, item })))
      .find((entry) => entry.item.id === itemId);
    const selected = selectedEntry?.item;
    if (!selected) {
      cancelDeleteParallelRequirement(true);
      return;
    }

    const projectId = contextProject.value?.id;
    const targetBranch = selected.targetBranch?.trim();
    const baselineBranch = selectedEntry.group.baselineBranch?.trim();
    const deletedTitle =
      selected.title || pendingDeleteParallelRequirementTitle.value || "需求";

    const timestamp = createParallelTimestamp();
    let nextSelectedId = selectedParallelRequirementId.value;
    parallelRequirementGroups.value = parallelRequirementGroups.value.map(
      (group) => {
        const shouldUpdate = group.items.some((item) => item.id === itemId);
        return shouldUpdate
          ? {
              ...group,
              items: group.items.filter((item) => item.id !== itemId),
              updatedAt: timestamp,
            }
          : group;
      },
    );
    if (selectedParallelRequirementId.value === itemId) {
      const firstItem = parallelRequirementGroups.value.flatMap(
        (group) => group.items,
      )[0];
      nextSelectedId = firstItem?.id ?? "";
    }
    selectedParallelRequirementId.value = nextSelectedId;
    syncParallelRequirementContentDraft();
    cancelEditParallelRequirement();
    await persistParallelRequirements();

    if (projectId && targetBranch) {
      try {
        // 删除需求逻辑最后清理目标分支；若当前停留在目标分支，先切回基线分支再删除。
        if (baselineBranch) {
          await bridge.agent.switchGitBranch(projectId, baselineBranch);
        }
        await bridge.agent.deleteGitBranch(projectId, {
          branch: targetBranch,
          force: true,
          deleteRemote: false,
        });
      } catch (e) {
        toast.show(
          `需求「${deletedTitle}」已删除，但目标分支删除失败：${formatError(e)}`,
          "error",
        );
        cancelDeleteParallelRequirement(true);
        return;
      }
    }

    toast.show(`需求「${deletedTitle}」已删除`, "success");
    cancelDeleteParallelRequirement(true);
  } finally {
    deletingParallelRequirementId.value = "";
  }
}

async function deleteParallelRequirementGroup(groupId: string, event?: Event) {
  event?.stopPropagation();
  if (isParallelRequirementQueueRunning.value) return;
  const group = findParallelRequirementGroup(groupId);
  if (!group) return;
  const ok = window.confirm(
    `确定删除分组「${group.title}」吗？分组内的需求和隔离子会话也会一并删除。`,
  );
  if (!ok) return;
  parallelRequirementGroups.value = parallelRequirementGroups.value.filter(
    (item) => item.id !== groupId,
  );
  const { [groupId]: _removed, ...restDrafts } = parallelItemDrafts.value;
  parallelItemDrafts.value = restDrafts;
  if (
    group.items.some((item) => item.id === selectedParallelRequirementId.value)
  ) {
    selectedParallelRequirementId.value =
      parallelRequirementGroups.value.flatMap((item) => item.items)[0]?.id ??
      "";
    syncParallelRequirementContentDraft();
  }
  await persistParallelRequirements();
}

async function saveParallelRequirementContent(silent = false) {
  if (isParallelRequirementQueueRunning.value && !silent) return;
  const selected = selectedParallelRequirement.value;
  if (!selected) return;
  const timestamp = createParallelTimestamp();
  const attachments = toMessageAttachments(
    parallelRequirementAttachmentsDraft.value,
  );
  parallelRequirementGroups.value = parallelRequirementGroups.value.map(
    (group) =>
      group.id === selected.group.id
        ? {
            ...group,
            updatedAt: timestamp,
            items: group.items.map((item) =>
              item.id === selected.item.id
                ? {
                    ...item,
                    content: parallelRequirementContentDraft.value,
                    attachments: attachments.length ? attachments : undefined,
                    updatedAt: timestamp,
                  }
                : item,
            ),
          }
        : group,
  );
  await persistParallelRequirements();
  if (!silent) toast.show("需求内容已保存", "success");
}

function triggerParallelRequirementFilePick() {
  if (isParallelRequirementQueueRunning.value) return;
  parallelRequirementFileInputRef.value?.click();
}

async function addParallelRequirementAttachmentsFromFiles(
  files: FileList | File[],
) {
  if (isParallelRequirementQueueRunning.value) return;
  try {
    const picked = await readFilesAsAttachments(
      files,
      parallelRequirementAttachmentsDraft.value.length,
    );
    parallelRequirementAttachmentsDraft.value = [
      ...parallelRequirementAttachmentsDraft.value,
      ...picked,
    ];
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function handleParallelRequirementFilesSelected(event: Event) {
  if (isParallelRequirementQueueRunning.value) return;
  const inputEl = event.target as HTMLInputElement;
  const files = inputEl.files;
  if (!files?.length) return;
  void addParallelRequirementAttachmentsFromFiles(files).finally(() => {
    inputEl.value = "";
  });
}

function handleParallelRequirementPaste(event: ClipboardEvent) {
  if (isParallelRequirementQueueRunning.value) {
    event.preventDefault();
    return;
  }
  const clipboardData = event.clipboardData;
  if (!clipboardData) return;
  const files = extractClipboardFiles(clipboardData);
  if (!files.length) return;
  event.preventDefault();
  void readFilesAsAttachments(
    files,
    parallelRequirementAttachmentsDraft.value.length,
  )
    .then((attachments) => {
      parallelRequirementAttachmentsDraft.value = [
        ...parallelRequirementAttachmentsDraft.value,
        ...attachments,
      ];
    })
    .catch((e) => toast.show(formatError(e), "error"));
}

function handleParallelRequirementDrop(event: DragEvent) {
  if (isParallelRequirementQueueRunning.value) {
    event.preventDefault();
    return;
  }
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  event.preventDefault();
  void addParallelRequirementAttachmentsFromFiles(files);
}

function removeParallelRequirementAttachment(attachmentId: string) {
  if (isParallelRequirementQueueRunning.value) return;
  const target = parallelRequirementAttachmentsDraft.value.find(
    (item) => item.id === attachmentId,
  );
  if (target?.previewUrl?.startsWith("blob:"))
    URL.revokeObjectURL(target.previewUrl);
  parallelRequirementAttachmentsDraft.value =
    parallelRequirementAttachmentsDraft.value.filter(
      (item) => item.id !== attachmentId,
    );
}

function archiveParallelPanel() {
  parallelPanelOpen.value = false;
}

async function runParallelRequirementQueue(
  group: ParallelRequirementGroup,
  event?: Event,
) {
  event?.stopPropagation();
  if (isParallelRequirementQueueRunning.value) {
    toast.show("需求队列正在执行中", "info");
    return;
  }

  runningParallelRequirementQueueGroupId.value = group.id;
  let latestGroup: any = null;
  try {
    // 开始执行前先把右侧正在编辑但尚未点击“保存”的需求内容/截图同步到本地数据。
    // 否则队列从左侧 group 快照读取时，会拿不到当前编辑框里的最新附件。
    if (selectedParallelRequirement.value?.group.id === group.id) {
      await saveParallelRequirementContent(true);
    }
    latestGroup =
      parallelRequirementGroups.value.find((entry) => entry.id === group.id) ??
      group;
    const project = contextProject.value;
    if (!project) {
      toast.show(t("agent.addProjectFirst"), "info");
      return;
    }
    if (latestGroup.baselineBranch) {
      const baselineBranch = latestGroup.baselineBranch.trim();
      // const branchResult = await bridge.agent.listGitBranches(project.id);
      // const currentBranch = branchResult.current.trim();
      // if (currentBranch !== baselineBranch) {
      //   toast.show(`当前分支必须是基线分支「${baselineBranch}」，当前为「${currentBranch || '未知分支'}」，请先切换后再操作。`, "info");
      //   return;
      // }

      const result = await bridge.agent.checkGitBranchClean(
        project.id,
        baselineBranch,
      );
      if (!result.clean) {
        toast.show("基线分支必须是干净的，请先提交再操作。", "info");
        return;
      }
    }

    const queue = parallelRequirementRunnableItems(latestGroup);
    if (!queue.length) {
      toast.show("当前分组没有可执行的需求内容", "info");
      return;
    }

    runningParallelRequirementQueueGroupId.value = latestGroup.id;
    parallelActiveTab.value = "subChat";
    for (const item of queue) {
      if (isParallelRequirementCompleted(item)) {
        toast.show(`需求「${item.title}」已完成，已跳过`, "info");
        continue;
      }
      const content = (item.content ?? "").trim();

      // 切换目标分支
      const targetBranch = item.targetBranch?.trim();
      if (targetBranch) {
        await bridge.agent.switchGitBranch(
          project.id,
          targetBranch,
          latestGroup.baselineBranch,
        );
      }

      const attachments = cloneMessageAttachments(item.attachments ?? []);
      if (!content && !attachments.length) continue;
      runningParallelRequirementQueueItemId.value = item.id;
      selectedParallelRequirementId.value = item.id;
      syncParallelRequirementContentDraft();
      syncSelectedParallelChildSessionDraft();
      await nextTick();

      const tab = selectedParallelSideChatTab.value;
      if (!tab || selectedParallelRequirement.value?.item.id !== item.id)
        continue;
      const draft = sideChatDraft(tab.id);
      if (draft.pending) {
        toast.show(`需求「${item.title}」正在执行，已跳过`, "info");
        continue;
      }
      await sendParallelChatMessage({
        content,
        attachments,
      });

      await commitParallelRequirementTargetBranch(project.id, item);
    }
    const baselineBranch = latestGroup.baselineBranch?.trim();
    if (baselineBranch) {
      await bridge.agent.switchGitBranch(project.id, baselineBranch);
    }
    toast.show("需求队列执行完成", "success");
  } catch (e) {
    toast.show(formatError(e), "error");
  } finally {
    runningParallelRequirementQueueGroupId.value = "";
    runningParallelRequirementQueueItemId.value = "";
  }
}

async function persistParallelRequirementChildSession(
  itemId: string,
  childSession: AgentChildSession,
) {
  const timestamp = createParallelTimestamp();
  parallelRequirementGroups.value = parallelRequirementGroups.value.map(
    (group) => {
      const hasItem = group.items.some((item) => item.id === itemId);
      if (!hasItem) return group;
      return {
        ...group,
        updatedAt: timestamp,
        items: group.items.map((item) =>
          item.id === itemId
            ? {
                ...item,
                parallelChildSession: childSession,
                childSessionId: undefined,
                updatedAt: timestamp,
              }
            : item,
        ),
      };
    },
  );
  await persistParallelRequirements();
}

function ensureParallelSideChatSession(
  tab: ProjectSideTab,
  draft: SideChatDraft,
) {
  const selected = selectedParallelRequirement.value;
  if (!selected) throw new Error("请先选择需求");
  if (draft.session) {
    tab.sessionId = draft.session.id;
    return draft.session;
  }
  if (selected.item.parallelChildSession) {
    draft.session = selected.item.parallelChildSession;
    tab.sessionId = selected.item.parallelChildSession.id;
    return selected.item.parallelChildSession;
  }
  const timestamp = createParallelTimestamp();
  const childSession: AgentChildSession = {
    id: crypto.randomUUID(),
    title: selected.item.title,
    modelId: currentSession.value?.modelId ?? activeModel.value?.id,
    createdAt: timestamp,
    updatedAt: timestamp,
    messages: [],
  };
  draft.session = childSession;
  tab.sessionId = childSession.id;
  return childSession;
}

async function sendParallelChatMessage(override?: {
  content: string;
  attachments?: MessageAttachment[];
  slashChips?: SlashChipMeta[];
}) {
  if (isParallelRequirementQueueRunning.value && !override) return;
  const tab = selectedParallelSideChatTab.value;
  const selected = selectedParallelRequirement.value;
  if (!tab || !selected) return;
  const draft = sideChatDraft(tab.id);
  const isQueueSend = Boolean(override);
  const content = (override?.content ?? draft.input).trim();
  const attachments =
    override?.attachments ?? toMessageAttachments(draft.pendingAttachments);
  const slashChips = override?.slashChips;
  if (!content && !attachments.length && !slashChips?.length) return;
  if (draft.pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }

  const selectedAtStart = selected;
  const projectIdAtStart = contextProject.value?.id ?? "";
  setSideChatError(tab.id, "");
  const editingMessageId = isQueueSend ? null : draft.editingMessageId;
  if (!isQueueSend) {
    draft.input = "";
    draft.editingMessageId = null;
    draft.editingAttachmentIds = [];
    revokeAttachmentPreviews(draft.pendingAttachments);
    draft.pendingAttachments = [];
  }

  const sendOnce = async (): Promise<void> => {
    const projectId = contextProject.value?.id;
    if (!projectId) throw new Error(t("agent.addProjectFirst"));
    const session = ensureParallelSideChatSession(tab, draft);
    const stream = sideChatStream(tab.id);
    stream.reset();
    draft.turnFileChanges = [];
    draft.currentRoundTokenUsage = undefined;
    const originalMessage = editingMessageId
      ? session.messages.find((message) => message.id === editingMessageId)
      : null;
    if (editingMessageId && !originalMessage)
      throw new Error(AgentErrors.SESSION_NOT_FOUND);
    const optimisticUserMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content,
      createdAt: new Date().toISOString(),
      // 编辑重发以输入框为准（附件已回填，见 handleEditSideChatMessage）。
      attachments: attachments.length ? attachments : undefined,
      slashChips: slashChips?.length ? slashChips : originalMessage?.slashChips,
    };
    // 仅做前端乐观展示，不要在请求完成前持久化。
    // 后端发送接口会基于 parallel-requirements.json 读取历史消息并追加本轮 user，
    // 如果这里先把 optimistic user 写入同一个文件，后端会再追加一次，导致两个相同 user。
    draft.session = {
      ...session,
      messages: editingMessageId
        ? replaceMessageTail(
            session.messages,
            editingMessageId,
            optimisticUserMessage,
          )
        : [...session.messages, optimisticUserMessage],
    };
    scrollParallelSideChatToBottom();

    const payload = {
      content,
      // 与主/子会话一致：显式传数组，用户删掉的附件要真正清空（undefined 会被后端当「沿用原附件」）。
      attachments,
      locale: getAgentPromptLocale(),
      trustDepth: trustDepth.value,
      slashChips: slashChips?.length ? slashChips : originalMessage?.slashChips,
    };

    if (requestedAbortSessionIds.has(session.id))
      throw new Error(AgentErrors.ABORTED);
    const updated = editingMessageId
      ? await bridge.agent.editLastParallelRequirementMessage(
          projectId,
          selected.item.id,
          editingMessageId,
          payload,
        )
      : await bridge.agent.sendParallelRequirementMessage(
          projectId,
          selected.item.id,
          payload,
        );
    draft.session = updated;
    if (selectedAtStart.item.id === selected.item.id) {
      await persistParallelRequirementChildSession(selected.item.id, updated);
    }
    emit("agent-reply-completed", updated.id);
    draft.currentRoundTokenUsage = lastMessageTokenUsage(updated.messages);
    scrollParallelSideChatToBottom();
    // 并行需求子会话不在会话表里：必须带 projectId + requirementId 才找得到落点。
    // 结果同时回写并行需求组，保证下拉里复用的那份副本也带着建议。
    void refreshFollowUpsForSideSession({
      session: updated,
      parallelRequirement: {
        projectId: projectIdAtStart,
        requirementId: selectedAtStart.item.id,
      },
      apply: async (next) => {
        draft.session = next;
        await persistParallelRequirementChildSession(
          selectedAtStart.item.id,
          next,
        );
      },
    });
  };

  try {
    draft.pending = true;
    // 计时起点与 pending 同期建立：与 `draft.pending` 同源，面板重建也能沿用。
    draft.pendingStartedAt = Date.now();
    // 新一轮从干净状态开始：上一轮的「已补充 / 正在收尾」不能带进这一轮。
    draft.pendingSupplemented = false;
    draft.pendingFinishing = false;
    await sendOnce();
  } catch (e) {
    // 与子会话同理：中止后也要回读磁盘，否则前端乐观消息的临时 id 会让删除/编辑报「会话不存在」。
    await refreshParallelChatAfterTurnFailure(
      projectIdAtStart,
      selectedAtStart.item.id,
      tab.id,
    );
    if (!isAbortedError(e)) {
      setSideChatError(tab.id, formatError(e));
    }
  } finally {
    if (draft.session?.id) requestedAbortSessionIds.delete(draft.session.id);
    draft.pending = false;
    // 维持「起点有效 ⟺ pending 为真」的不变量：本轮已结束，起点不再有意义。
    draft.pendingStartedAt = 0;
    // 干预结论态同样只活一轮。
    draft.pendingSupplemented = false;
    draft.pendingFinishing = false;
  }
}

async function stopParallelChatMessage() {
  if (isParallelRequirementQueueRunning.value) return;
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return;
  await stopSideChatMessage(tab.id);
}

function handleParallelSideChatKeydown(event: KeyboardEvent) {
  if (isParallelRequirementQueueRunning.value) {
    event.preventDefault();
    return;
  }
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  if (isImeCompositionKeydown(event)) return;
  event.preventDefault();
  void sendParallelChatMessage();
}

function handleParallelSideChatFilesSelected(event: Event) {
  if (isParallelRequirementQueueRunning.value) return;
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return;
  void handleSideChatFilesSelected(tab.id, event);
}

function handleParallelSideChatPaste(event: ClipboardEvent) {
  if (isParallelRequirementQueueRunning.value) {
    event.preventDefault();
    return;
  }
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return;
  handleSideChatPaste(tab.id, event);
}

function handleEditParallelSideChatMessage(message: ChatMessage) {
  if (isParallelRequirementQueueRunning.value) return;
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return;
  handleEditSideChatMessage(tab, message);
}

async function archiveParallelChildSession() {
  if (isParallelRequirementQueueRunning.value) return;
  const tab = selectedParallelSideChatTab.value;
  const selected = selectedParallelRequirement.value;
  if (!tab?.sessionId || !selected) return;
  const draft = sideChatDraft(tab.id);
  if (draft.pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  const archivedSession = draft.session
    ? {
        ...draft.session,
        archivedAt: createParallelTimestamp(),
        updatedAt: createParallelTimestamp(),
      }
    : selected.item.parallelChildSession
      ? {
          ...selected.item.parallelChildSession,
          archivedAt: createParallelTimestamp(),
          updatedAt: createParallelTimestamp(),
        }
      : null;
  if (!archivedSession) return;
  draft.session = archivedSession;
  await persistParallelRequirementChildSession(
    selected.item.id,
    archivedSession,
  );
  toast.show(t("agent.sessionArchived"), "success");
}

function projectSideTabLabel(type: ProjectSideTabType) {
  if (type === "terminal") return t("agent.projectSideTabTerminal");
  if (type === "browser") return t("agent.projectSideTabBrowser");
  if (type === "file_viewer") return t("agent.projectSideTabFileViewer");
  if (type === "code_editor") return t("agent.projectSideTabCodeEditor");
  return t("agent.projectSideTabSideChat");
}

function isBrowserTab(tab: ProjectSideTab | null | undefined) {
  return tab?.type === "browser";
}

function normalizeBrowserUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  if (
    trimmed.includes(".") ||
    trimmed === "localhost" ||
    /^localhost[:/]/i.test(trimmed)
  ) {
    return `https://${trimmed}`;
  }
  return `https://www.baidu.com/s?wd=${encodeURIComponent(trimmed)}`;
}

function browserAspectRatioOption(id?: string) {
  return findBrowserAspectRatioOption(id);
}

function browserAspectRatioLabel(tab: ProjectSideTab) {
  return browserAspectRatioOption(tab.browserAspectRatio).label;
}

function browserWebviewWrapStyle(tab: ProjectSideTab) {
  const option = browserAspectRatioOption(tab.browserAspectRatio);
  if (option.id === "auto" || !option.width || !option.height) return {};
  return {
    aspectRatio: `${option.width} / ${option.height}`,
    alignSelf: "center",
    width: "auto",
    maxWidth: "100%",
  };
}

function toggleBrowserAspectMenu(tab: ProjectSideTab) {
  browserMoreMenuOpenTabId.value = "";
  browserAspectMenuOpenTabId.value =
    browserAspectMenuOpenTabId.value === tab.id ? "" : tab.id;
}

function selectBrowserAspectRatio(
  tab: ProjectSideTab,
  option: BrowserAspectRatioOption,
) {
  applyProjectSideTabPatch(tab, { browserAspectRatio: option.id });
  browserAspectMenuOpenTabId.value = "";
  cacheCurrentProjectSideTabsState();
}

function toggleBrowserMoreMenu(tab: ProjectSideTab) {
  browserAspectMenuOpenTabId.value = "";
  browserMoreMenuOpenTabId.value =
    browserMoreMenuOpenTabId.value === tab.id ? "" : tab.id;
}

async function openBrowserTabExternal(tab: ProjectSideTab) {
  const webview = browserWebview(tab.id);
  const url =
    webview?.getURL?.() || tab.url || tab.webviewSrc || tab.urlDraft || "";
  const normalized = normalizeBrowserUrl(url);
  browserMoreMenuOpenTabId.value = "";
  if (!normalized) return;
  try {
    if (isElectronRuntime) {
      await bridge.app.openExternal(normalized);
    } else {
      window.open(normalized, "_blank", "noopener,noreferrer");
    }
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function setBrowserWebviewRef(tabId: string, el: unknown) {
  const nextEl =
    el instanceof HTMLElement ? (el as ElectronWebviewElement) : null;
  if (browserWebviewEls.value[tabId] === nextEl) return;
  browserWebviewEls.value[tabId] = nextEl;
  const tab = browserTabById(tabId);
  if (tab) {
    const initialSrc = isBrowserTab(tab)
      ? normalizeBrowserUrl(
          tab.webviewSrc || tab.url || "https://www.baidu.com",
        )
      : "";
    applyProjectSideTabPatch(tab, {
      webviewReady: false,
      ...(initialSrc
        ? {
            webviewSrc: initialSrc,
            url: tab.url || initialSrc,
            urlDraft: tab.urlDraft || initialSrc,
          }
        : {}),
    });
  }
}

function browserWebview(tabId: string) {
  return browserWebviewEls.value[tabId] ?? null;
}

function browserConsoleLogLevelLabel(
  level?: number,
): BrowserConsoleLogEntry["levelLabel"] {
  if (level === 0) return "debug";
  if (level === 1) return "debug";
  if (level === 2) return "log";
  if (level === 3) return "warning";
  if (level === 4) return "error";
  return "log";
}

function browserConsoleTabKey(tabId: string) {
  return tabId.trim();
}

function browserConsoleLogsForTab(tabId: string) {
  return browserConsoleLogs.value[browserConsoleTabKey(tabId)] ?? [];
}

function setBrowserConsoleLogsForTab(
  tabId: string,
  entries: BrowserConsoleLogEntry[],
) {
  const key = browserConsoleTabKey(tabId);
  browserConsoleLogs.value = {
    ...browserConsoleLogs.value,
    [key]: entries,
  };
}

function appendBrowserConsoleLog(
  tabId: string,
  entry: Omit<BrowserConsoleLogEntry, "id" | "tabId" | "timestamp"> & {
    timestamp?: string;
  },
) {
  const key = browserConsoleTabKey(tabId);
  const nextEntry: BrowserConsoleLogEntry = {
    id: crypto.randomUUID(),
    tabId: key,
    timestamp: entry.timestamp ?? new Date().toISOString(),
    level: entry.level,
    levelLabel: entry.levelLabel,
    message: entry.message,
    sourceId: entry.sourceId,
    line: entry.line,
    url: entry.url,
    title: entry.title,
  };
  const current = browserConsoleLogs.value[key] ?? [];
  const next = [...current, nextEntry];
  setBrowserConsoleLogsForTab(key, next.slice(-500));
  return nextEntry;
}

function browserConsoleMessageText(event: BrowserConsoleMessageEvent) {
  const message = typeof event.message === "string" ? event.message : "";
  return message.trim();
}

function hideBrowserContextMenu() {
  browserContextMenu.value.visible = false;
}

function browserContextMenuSize() {
  const menu = document.querySelector(
    ".browser-context-menu",
  ) as HTMLElement | null;
  const rect = menu?.getBoundingClientRect();
  return {
    width: rect?.width && Number.isFinite(rect.width) ? rect.width : 286,
    height: rect?.height && Number.isFinite(rect.height) ? rect.height : 410,
  };
}

function calculateBrowserContextMenuPosition(
  pointX: number,
  pointY: number,
  menuSize = browserContextMenuSize(),
) {
  const menuWidth = menuSize.width;
  const menuHeight = menuSize.height;
  const margin = 8;
  const offset = 8;
  const viewportWidth =
    typeof window === "undefined" ? 1200 : window.innerWidth;
  const viewportHeight =
    typeof window === "undefined" ? 800 : window.innerHeight;

  const offsetRight = 50;

  const clampLeft = (value: number) =>
    Math.min(
      Math.max(value, margin),
      viewportWidth - menuWidth - margin - offsetRight,
    );
  const clampTop = (value: number) =>
    Math.min(
      Math.max(value, margin),
      viewportHeight - menuHeight - margin - offsetRight,
    );

  return {
    left: clampLeft(pointX + offset),
    top: clampTop(pointY + offset),
  };
}

function browserTabById(tabId: string) {
  return (
    projectSideTabs.value.find((item) => item.id === tabId) ??
    Object.values(projectSideSessionCaches.value)
      .flatMap((cache) => cache.tabs)
      .find((item) => item.id === tabId) ??
    null
  );
}

function activeBrowserControlTab() {
  const activeTab = activeProjectSideTab.value;
  if (activeTab && activeTab.type === "browser") return activeTab;
  return (
    projectSideTabs.value.find((tab) => tab.type === "browser") ??
    Object.values(projectSideSessionCaches.value)
      .flatMap((cache) => cache.tabs)
      .find((tab) => tab.type === "browser") ??
    null
  );
}

function browserContextUrl(
  params: BrowserContextMenuParams | null | undefined,
) {
  return (
    params?.linkURL ||
    params?.srcURL ||
    params?.pageURL ||
    params?.frameURL ||
    ""
  );
}

function browserContextHasImage(
  params: BrowserContextMenuParams | null | undefined,
) {
  return Boolean(
    params?.srcURL || params?.hasImageContents || params?.mediaType === "image",
  );
}

function canAddBrowserDomToMainChat(
  params: BrowserContextMenuParams | null | undefined,
) {
  return typeof params?.x === "number" && typeof params?.y === "number";
}

function isRecognizedLocalDevelopmentUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "::1" ||
      hostname === "0.0.0.0"
    )
      return true;
    if (/^127(?:\.\d{1,3}){3}$/.test(hostname)) return true;
    if (/^10(?:\.\d{1,3}){3}$/.test(hostname)) return true;
    if (/^192\.168(?:\.\d{1,3}){2}$/.test(hostname)) return true;
    const private172 = hostname.match(/^172\.(\d{1,3})(?:\.\d{1,3}){2}$/);
    if (
      private172 &&
      Number(private172[1]) >= 16 &&
      Number(private172[1]) <= 31
    )
      return true;
    return hostname.endsWith(".local");
  } catch {
    return false;
  }
}

function buildBrowserDomContextAttachment(
  payload: BrowserDomContextPayload,
): PendingAttachment {
  const ancestorLines = (payload.ancestorPath ?? [])
    .slice(0, 8)
    .map(
      (item, index) =>
        `${index + 1}. <${item.tag}> ${item.selector || "未生成"}${item.text ? ` ｜ ${item.text.slice(0, 120)}` : ""}`,
    );
  const lines = [
    "[浏览器 DOM 上下文]",
    `页面标题: ${payload.title || "未命名页面"}`,
    `页面地址: ${payload.url}`,
    `添加时间: ${new Date().toISOString()}`,
    payload.source ? `来源: ${payload.source}` : "来源: 右键 DOM 缓存",
    `元素: <${payload.tag}>`,
    `选择器: ${payload.selector || "未生成"}`,
    payload.text ? `文本: ${payload.text}` : "文本: （无可见文本）",
    `位置: x=${payload.rect.x}, y=${payload.rect.y}, width=${payload.rect.width}, height=${payload.rect.height}`,
  ];

  if (ancestorLines.length) {
    lines.push("", "右键元素祖先链:", ...ancestorLines);
  }

  lines.push("", "完整 DOM:", payload.outerHTML);
  const text = lines.join("\n");

  return {
    id: crypto.randomUUID(),
    kind: "file",
    name: `DOM · ${payload.tag || "element"}`,
    mimeType: "text/x-forge-webview-dom",
    data: "",
    textContent: text,
    size: new Blob([text]).size,
  };
}

function buildBrowserDomContextRecorderScript() {
  return `
(() => {
  const recorderVersion = '20260814-dom-context-v3';
  if (window.__forgeBrowserDomContextRecorderInstalled__ && window.__forgeBrowserDomContextRecorderVersion__ === recorderVersion) {
    return { ok: true, installed: false, version: recorderVersion };
  }
  if (window.__forgeBrowserDomContextRecorderHandler__) {
    document.removeEventListener('contextmenu', window.__forgeBrowserDomContextRecorderHandler__, true);
  }
  const cssEscape = (value) => {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  };
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || '1') !== 0;
  };
  const textOf = (el) => (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().replace(/\\s+/g, ' ');
  const selectorOf = (el) => {
    if (el.id) return '#' + cssEscape(el.id);
    const name = el.getAttribute('name');
    if (name) return el.tagName.toLowerCase() + '[name="' + String(name).replace(/"/g, '\\\"') + '"]';
    const aria = el.getAttribute('aria-label');
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + String(aria).replace(/"/g, '\\\"') + '"]';
    const classes = String(el.className || '').split(/\\s+/).filter(Boolean).slice(0, 3);
    if (classes.length) return el.tagName.toLowerCase() + '.' + classes.map(cssEscape).join('.');
    return el.tagName.toLowerCase();
  };
  const frameworkMetaOf = (el) => {
    const hints = [];
    const attributes = Object.fromEntries(Array.from(el.attributes || []).slice(0, 30).map((attr) => [attr.name, attr.value]));
    let componentName = '';
    let sourceFile = '';
    let sourceLine;
    let current = el;
    let guard = 0;
    while (current instanceof Element && guard < 8) {
      const vue = current.__vueParentComponent__ || current.__vueParentComponent;
      if (vue) {
        const type = vue.type || {};
        componentName = componentName || type.name || type.__name || '';
        sourceFile = sourceFile || type.__file || '';
        hints.push('vue');
      }
      const fiberKey = Object.keys(current).find((key) => key.startsWith('__reactFiber$'));
      let fiber = fiberKey ? current[fiberKey] : null;
      let fiberGuard = 0;
      while (fiber && fiberGuard < 12) {
        const debugSource = fiber._debugSource || fiber._debugOwner?._debugSource;
        const type = fiber.elementType || fiber.type;
        componentName = componentName || type?.displayName || type?.name || '';
        if (debugSource?.fileName) sourceFile = sourceFile || debugSource.fileName;
        if (debugSource?.lineNumber) sourceLine = sourceLine || Number(debugSource.lineNumber);
        fiber = fiber.return;
        fiberGuard += 1;
      }
      if (fiberKey) hints.push('react');
      current = current.parentElement;
      guard += 1;
    }
    return { componentName, sourceFile, sourceLine, frameworkHints: [...new Set(hints)], attributes };
  };
  const elementPayload = (el, source) => {
    const rect = el.getBoundingClientRect();
    return {
      url: location.href,
      title: document.title,
      tag: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      text: textOf(el).slice(0, 3000),
      outerHTML: String(el.outerHTML || '').slice(0, 60000),
      ...frameworkMetaOf(el),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      source,
    };
  };
  const ancestorPathOf = (start) => {
    const result = [];
    let current = start;
    let guard = 0;
    while (current instanceof Element && current !== document.documentElement && guard < 10) {
      if (visible(current)) result.push(elementPayload(current, 'ancestor-path'));
      current = current.parentElement;
      guard += 1;
    }
    return result;
  };
  const refineElement = (start) => {
    if (!(start instanceof Element)) return null;
    let current = start;
    let guard = 0;
    while (current instanceof Element && current.parentElement && guard < 6) {
      const parent = current.parentElement;
      const currentTag = current.tagName.toLowerCase();
      const parentTag = parent.tagName.toLowerCase();
      const currentClass = String(current.className || '');
      const parentUseful = Boolean(parent.getAttribute('data-tab') || parent.getAttribute('href') || parent.getAttribute('aria-label') || parent.getAttribute('role') || ['a', 'button', 'input', 'textarea', 'select'].includes(parentTag));
      const currentUseful = Boolean(current.getAttribute('data-tab') || current.getAttribute('href') || current.getAttribute('aria-label') || current.getAttribute('role') || ['a', 'button', 'input', 'textarea', 'select'].includes(currentTag) || textOf(current));
      const isDecorative = /(underline|icon|arrow|caret|divider|line)/i.test(currentClass) && !current.getAttribute('data-tab') && !current.getAttribute('href') && !current.getAttribute('aria-label');
      if (isDecorative && parentUseful) {
        current = parent;
        guard += 1;
        continue;
      }
      if (!currentUseful && parentUseful) {
        current = parent;
        guard += 1;
        continue;
      }
      break;
    }
    return current;
  };
  const capture = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const pathElements = path.filter((node) => node instanceof Element).filter(visible);
    let el = null;
    for (const node of pathElements) {
      const refined = refineElement(node);
      if (refined) {
        el = refined;
        break;
      }
    }
    if (!el) {
      const fallback = event.target instanceof Element ? event.target : event.target && event.target.parentElement instanceof Element ? event.target.parentElement : null;
      el = refineElement(fallback);
    }
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const payload = elementPayload(el, 'contextmenu-event');
    window.__forgeBrowserLastDomContext__ = {
      ...payload,
      ancestorPath: ancestorPathOf(el),
      x: Number.isFinite(event.clientX) ? Math.round(event.clientX) : Math.round(rect.left + rect.width / 2),
      y: Number.isFinite(event.clientY) ? Math.round(event.clientY) : Math.round(rect.top + rect.height / 2),
      timestamp: new Date().toISOString(),
    };
  };
  document.addEventListener('contextmenu', capture, true);
  window.__forgeBrowserDomContextRecorderHandler__ = capture;
  window.__forgeBrowserDomContextRecorderVersion__ = recorderVersion;
  window.__forgeBrowserDomContextRecorderInstalled__ = true;
  return { ok: true, installed: true, version: recorderVersion };
})()
`;
}

async function installBrowserDomContextRecorder(
  webview: ElectronWebviewElement,
) {
  if (!webview.executeJavaScript) return null;
  try {
    return await webview.executeJavaScript(
      buildBrowserDomContextRecorderScript(),
    );
  } catch {
    return null;
  }
}

async function readBrowserCachedDomContext(webview: ElectronWebviewElement) {
  if (!webview.executeJavaScript) return null;
  try {
    const payload = await webview.executeJavaScript(`
(() => {
  const value = window.__forgeBrowserLastDomContext__ || null;
  return value ? JSON.parse(JSON.stringify(value)) : null;
})()
`);
    if (!payload || typeof payload !== "object") return null;
    return payload as BrowserDomContextPayload;
  } catch {
    return null;
  }
}

function isFreshBrowserDomContext(
  payload: BrowserDomContextPayload | null,
  params: BrowserContextMenuParams | null,
) {
  if (!payload) return false;
  if (params?.pageURL && payload.url && params.pageURL !== payload.url)
    return false;
  if (payload.timestamp) {
    const ageMs = Date.now() - new Date(payload.timestamp).getTime();
    if (Number.isFinite(ageMs) && ageMs > 30_000) return false;
  }
  return true;
}

function stripBrowserDomContextRuntimeFields(
  payload: BrowserDomContextPayload,
): BrowserDomContextPayload {
  const {
    x: _x,
    y: _y,
    timestamp: _timestamp,
    source: _source,
    ...rest
  } = payload;
  return rest;
}

async function getBrowserDomContextAtPoint(
  webview: ElectronWebviewElement,
  params: BrowserContextMenuParams,
): Promise<BrowserDomContextPayload> {
  if (typeof params.x !== "number" || typeof params.y !== "number") {
    throw new Error("未获取到右键元素坐标");
  }
  const webviewRect = webview.getBoundingClientRect();
  const localX = Number.isFinite(webviewRect.left)
    ? params.x - webviewRect.left
    : Number.NaN;
  const localY = Number.isFinite(webviewRect.top)
    ? params.y - webviewRect.top
    : Number.NaN;
  const payload = (await webview.executeJavaScript?.(`
(() => {
  const rawX = ${JSON.stringify(params.x)};
  const rawY = ${JSON.stringify(params.y)};
  const localX = ${JSON.stringify(localX)};
  const localY = ${JSON.stringify(localY)};
  const linkURL = ${JSON.stringify(params.linkURL ?? "")};
  const srcURL = ${JSON.stringify(params.srcURL ?? "")};
  const selectionText = ${JSON.stringify(params.selectionText ?? "")};
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
  const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
  const visualViewport = window.visualViewport;
  const visualOffsetX = visualViewport?.offsetLeft || 0;
  const visualOffsetY = visualViewport?.offsetTop || 0;
  const cssEscape = (value) => {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  };
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || '1') !== 0;
  };
  const textOf = (el) => (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || el.title || '').trim().replace(/\\s+/g, ' ');
  const selectorOf = (el) => {
    if (el.id) return '#' + cssEscape(el.id);
    const parts = [];
    let current = el;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      const name = current.getAttribute('name');
      const aria = current.getAttribute('aria-label');
      const classes = String(current.className || '').split(/\\s+/).filter(Boolean).slice(0, 2);
      if (name) part += '[name="' + String(name).replace(/"/g, '\\\"') + '"]';
      else if (aria) part += '[aria-label="' + String(aria).replace(/"/g, '\\\"') + '"]';
      else if (classes.length) part += '.' + classes.map(cssEscape).join('.');
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
      }
      parts.unshift(part);
      if (parts.length >= 4 || name || aria || classes.length) break;
      current = parent;
    }
    return parts.join(' > ');
  };
  const frameworkMetaOf = (el) => {
    const hints = [];
    const attributes = Object.fromEntries(Array.from(el.attributes || []).slice(0, 30).map((attr) => [attr.name, attr.value]));
    let componentName = '';
    let sourceFile = '';
    let sourceLine;
    let current = el;
    let guard = 0;
    while (current instanceof Element && guard < 8) {
      const vue = current.__vueParentComponent__ || current.__vueParentComponent;
      if (vue) {
        const type = vue.type || {};
        componentName = componentName || type.name || type.__name || '';
        sourceFile = sourceFile || type.__file || '';
        hints.push('vue');
      }
      const fiberKey = Object.keys(current).find((key) => key.startsWith('__reactFiber$'));
      let fiber = fiberKey ? current[fiberKey] : null;
      let fiberGuard = 0;
      while (fiber && fiberGuard < 12) {
        const debugSource = fiber._debugSource || fiber._debugOwner?._debugSource;
        const type = fiber.elementType || fiber.type;
        componentName = componentName || type?.displayName || type?.name || '';
        if (debugSource?.fileName) sourceFile = sourceFile || debugSource.fileName;
        if (debugSource?.lineNumber) sourceLine = sourceLine || Number(debugSource.lineNumber);
        fiber = fiber.return;
        fiberGuard += 1;
      }
      if (fiberKey) hints.push('react');
      current = current.parentElement;
      guard += 1;
    }
    return { componentName, sourceFile, sourceLine, frameworkHints: [...new Set(hints)], attributes };
  };
  const elementPayload = (el, source) => {
    const rect = el.getBoundingClientRect();
    return {
      url: location.href,
      title: document.title,
      tag: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      text: textOf(el).slice(0, 3000),
      outerHTML: String(el.outerHTML || '').slice(0, 60000),
      ...frameworkMetaOf(el),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      source,
    };
  };
  const ancestorPathOf = (start) => {
    const result = [];
    let current = start;
    let guard = 0;
    while (current instanceof Element && current !== document.documentElement && guard < 10) {
      if (visible(current)) result.push(elementPayload(current, 'ancestor-path'));
      current = current.parentElement;
      guard += 1;
    }
    return result;
  };
  const depthOf = (el) => {
    let depth = 0;
    let current = el;
    while (current?.parentElement) {
      depth += 1;
      current = current.parentElement;
    }
    return depth;
  };
  const rectContains = (rect, x, y, padding = 2) => (
    x >= rect.left - padding &&
    x <= rect.right + padding &&
    y >= rect.top - padding &&
    y <= rect.bottom + padding
  );
  const pointCandidateSets = [
    [localX, localY],
    [rawX, rawY],
    [rawX - scrollX, rawY - scrollY],
    [rawX - scrollX + visualOffsetX, rawY - scrollY + visualOffsetY],
    [rawX - visualOffsetX, rawY - visualOffsetY],
  ];
  const nearbyOffsets = [
    [0, 0],
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [2, 0], [-2, 0], [0, 2], [0, -2],
    [3, 0], [-3, 0], [0, 3], [0, -3],
    [4, 0], [-4, 0], [0, 4], [0, -4],
    [6, 0], [-6, 0], [0, 6], [0, -6],
  ];
  const cache = new Set();
  const pushCandidate = (list, el) => {
    if (!(el instanceof Element) || cache.has(el) || !visible(el)) return;
    cache.add(el);
    list.push(el);
  };
  const tryPoint = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const list = [];
    const direct = document.elementFromPoint(x, y);
    if (direct) pushCandidate(list, direct);
    const stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
    for (const item of stack) pushCandidate(list, item);
    if (list.length) return list[0];
    return null;
  };
  const findContainingElement = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const all = Array.from(document.querySelectorAll('body *'));
    let best = null;
    for (const el of all) {
      if (!visible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!rectContains(rect, x, y, 4)) continue;
      const area = Math.max(1, rect.width * rect.height);
      const score = area + depthOf(el) * 9 - textOf(el).length * 0.15;
      if (!best || score < best.score) {
        best = { el, score };
      }
    }
    return best?.el ?? null;
  };
  const resolvePoint = (x, y) => {
    for (const [dx, dy] of nearbyOffsets) {
      const px = x + dx;
      const py = y + dy;
      const hit = tryPoint(px, py) || findContainingElement(px, py);
      if (hit) return hit;
    }
    return null;
  };
  const candidateElements = [];
  for (const [x, y] of pointCandidateSets) {
    const el = resolvePoint(x, y);
    if (el) candidateElements.push(el);
  }
  let el = candidateElements[0] ?? null;
  if (!el && linkURL) {
    const candidates = Array.from(document.querySelectorAll('a[href]')).filter(visible);
    el = candidates.find((item) => {
      const href = item.href || item.getAttribute('href') || '';
      return href === linkURL || href.endsWith(linkURL) || linkURL.endsWith(href) || textOf(item).includes(linkURL);
    }) || null;
  }
  if (!el && srcURL) {
    const candidates = Array.from(document.querySelectorAll('img, video, source')).filter(visible);
    el = candidates.find((item) => {
      const value = item instanceof HTMLImageElement
        ? (item.currentSrc || item.src || item.getAttribute('src') || '')
        : item instanceof HTMLVideoElement
          ? (item.currentSrc || item.src || item.getAttribute('src') || '')
          : item.getAttribute('src') || item.getAttribute('srcset') || '';
      return value === srcURL || value.endsWith(srcURL) || srcURL.endsWith(value);
    }) || null;
  }
  if (!el && selectionText) {
    const text = selectionText.trim();
    if (text) {
      const candidates = Array.from(document.querySelectorAll('button, a, input, textarea, select, [role="button"], [role="link"], [onclick], [tabindex]:not([tabindex="-1"])')).filter(visible);
      el = candidates.find((item) => textOf(item).includes(text)) || null;
    }
  }
  if (!el) return { ok: false, error: 'Element not found at point' };
  if (el instanceof HTMLIFrameElement && el.contentDocument) {
    const iframeRect = el.getBoundingClientRect();
    const iframeX = Math.max(0, rawX - iframeRect.left);
    const iframeY = Math.max(0, rawY - iframeRect.top);
    const nested = el.contentDocument.elementFromPoint(iframeX, iframeY);
    if (nested && nested !== el) el = nested;
  }
  const rect = el.getBoundingClientRect();
  return {
    ok: true,
    url: location.href,
    title: document.title,
    tag: el.tagName.toLowerCase(),
    selector: selectorOf(el),
    text: textOf(el).slice(0, 3000),
    outerHTML: String(el.outerHTML || '').slice(0, 60000),
    ancestorPath: ancestorPathOf(el),
    source: 'point-lookup',
    rect: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  };
})()
`)) as
    | (BrowserDomContextPayload & { ok?: boolean; error?: string })
    | undefined;
  if (!payload?.ok) throw new Error(payload?.error || "读取 DOM 元素失败");
  const { ok: _ok, error: _error, ...result } = payload;
  return result;
}

async function addBrowserDomContextToMainChat(
  webview: ElectronWebviewElement,
  params: BrowserContextMenuParams | null,
) {
  if (!params) throw new Error("缺少右键菜单参数");
  if (pendingAttachments.value.length >= 20)
    throw new Error("附件数量已达上限");
  await installBrowserDomContextRecorder(webview);

  let payload: BrowserDomContextPayload | null = null;
  const cachedPayload = await readBrowserCachedDomContext(webview);
  if (isFreshBrowserDomContext(cachedPayload, params)) {
    payload = stripBrowserDomContextRuntimeFields(
      cachedPayload as BrowserDomContextPayload,
    );
  }

  if (!payload) {
    try {
      payload = await getBrowserDomContextAtPoint(webview, params);
    } catch (e) {
      const fallbackPayload = await readBrowserCachedDomContext(webview);
      if (isFreshBrowserDomContext(fallbackPayload, params)) {
        payload = stripBrowserDomContextRuntimeFields(
          fallbackPayload as BrowserDomContextPayload,
        );
      } else {
        throw e;
      }
    }
  }

  if (payload && (!payload.ancestorPath || !payload.ancestorPath.length)) {
    const fallbackPayload = await readBrowserCachedDomContext(webview);
    if (
      isFreshBrowserDomContext(fallbackPayload, params) &&
      fallbackPayload?.ancestorPath?.length
    ) {
      payload.ancestorPath = fallbackPayload.ancestorPath;
      payload.source = payload.source || fallbackPayload.source || "cached-dom";
    }
  }

  const domAttachment = buildBrowserDomContextAttachment(payload);
  if (isCliAgentMode.value) {
    cliPendingAttachments.value = [
      ...cliPendingAttachments.value,
      domAttachment,
    ];
  } else {
    pendingAttachments.value = [...pendingAttachments.value, domAttachment];
    cacheCurrentMainComposerDraft();
  }
  await nextTick();
  composerRef.value?.syncComposerHeight();
  composerRef.value?.focusInput();
  toast.show("已添加到 AI 主会话", "success");
}

function buildBrowserContextMenuItems(): BrowserContextMenuItem[] {
  const tab = browserTabById(browserContextMenu.value.tabId);
  const params = browserContextMenu.value.params;
  const editFlags = params?.editFlags ?? {};
  const selectionText = params?.selectionText?.trim() ?? "";
  const hasLink = Boolean(params?.linkURL);
  const hasImage = browserContextHasImage(params);
  const isEditable = Boolean(params?.isEditable);
  const pageUrl =
    params?.pageURL || params?.frameURL || tab?.url || tab?.webviewSrc || "";
  const isLocalDevelopmentPage = isRecognizedLocalDevelopmentUrl(pageUrl);
  const items: BrowserContextMenuItem[] = [
    {
      id: "addDomToMainChat",
      label: "添加到 AI 主会话",
      disabled: !canAddBrowserDomToMainChat(params),
    },
  ];

  if (isLocalDevelopmentPage) {
    items.push(
      {
        id: "openDomInVscode",
        label: "用 VS Code 打开对应代码",
        disabled: !canAddBrowserDomToMainChat(params),
      },
      {
        id: "openDomInCursor",
        label: "用 Cursor 打开对应代码",
        disabled: !canAddBrowserDomToMainChat(params),
      },
    );
  }

  items.push({ id: "separator" });

  if (hasLink) {
    items.push(
      { id: "openLinkNewTab", label: "在新标签页中打开链接" },
      { id: "copyLink", label: "复制链接地址" },
      { id: "separator" },
    );
  }

  if (hasImage) {
    items.push(
      { id: "openImageNewTab", label: "在新标签页中打开图片" },
      { id: "copyImageUrl", label: "复制图片地址" },
      { id: "separator" },
    );
  }

  if (selectionText) {
    items.push(
      { id: "copy", label: "复制", shortcut: "⌘C", disabled: false },
      {
        id: "searchSelection",
        label: `使用百度搜索“${selectionText.slice(0, 18)}${selectionText.length > 18 ? "..." : ""}”`,
      },
      { id: "separator" },
    );
  } else if (isEditable) {
    items.push(
      {
        id: "cut",
        label: "剪切",
        shortcut: "⌘X",
        disabled: editFlags.canCut === false,
      },
      {
        id: "copy",
        label: "复制",
        shortcut: "⌘C",
        disabled: editFlags.canCopy === false,
      },
      {
        id: "paste",
        label: "粘贴",
        shortcut: "⌘V",
        disabled: editFlags.canPaste === false,
      },
      { id: "separator" },
    );
  }

  items.push(
    {
      id: "back",
      label: "返回",
      shortcut: "⌘[",
      disabled: !(tab?.canGoBack ?? false),
    },
    {
      id: "forward",
      label: "前进",
      shortcut: "⌘]",
      disabled: !(tab?.canGoForward ?? false),
    },
    { id: "reload", label: tab?.loading ? "停止" : "重新加载", shortcut: "⌘R" },
    { id: "reloadIgnoringCache", label: "硬性重新加载", shortcut: "⇧⌘R" },
    { id: "separator" },
    {
      id: "selectAll",
      label: "全选",
      shortcut: "⌘A",
      disabled: isEditable ? editFlags.canSelectAll === false : false,
    },
    { id: "print", label: "打印...", shortcut: "⌘P" },
    { id: "separator" },
    { id: "viewSource", label: "查看网页源代码" },
    { id: "inspect", label: "检查" },
  );

  return items.filter((item, index, array) => {
    if (item.id !== "separator") return true;
    const prev = array[index - 1];
    const next = array[index + 1];
    return Boolean(
      prev && next && prev.id !== "separator" && next.id !== "separator",
    );
  });
}

const browserContextMenuItems = computed(buildBrowserContextMenuItems);

function showBrowserContextMenu(
  tab: ProjectSideTab,
  event: BrowserContextMenuEvent,
) {
  event.preventDefault();
  event.stopPropagation();
  const params = event.params ?? {};
  const webview = browserWebview(tab.id);
  if (webview) void installBrowserDomContextRecorder(webview);
  const webviewRect = webview?.getBoundingClientRect();
  const rawEvent = event as unknown as MouseEvent;
  const hasViewportPoint =
    typeof rawEvent.clientX === "number" &&
    typeof rawEvent.clientY === "number" &&
    (rawEvent.clientX > 0 || rawEvent.clientY > 0);
  const hasWebviewPoint =
    typeof params.x === "number" &&
    typeof params.y === "number" &&
    Boolean(webviewRect);
  const pointX = hasWebviewPoint
    ? (params.x ?? 0)
    : hasViewportPoint
      ? rawEvent.clientX
      : (webviewRect?.left ?? window.innerWidth / 2);
  const pointY = hasWebviewPoint
    ? (params.y ?? 0)
    : hasViewportPoint
      ? rawEvent.clientY
      : (webviewRect?.top ?? window.innerHeight / 2);
  const position = calculateBrowserContextMenuPosition(pointX, pointY);

  console.log("showBrowserContextMenu", {
    tab,
    event,
    params,
    webview,
    webviewRect,
    pointX,
    pointY,
    position,
  });
  browserContextMenu.value = {
    visible: true,
    tabId: tab.id,
    left: position.left,
    top: position.top,
    params,
  };
  void nextTick(() => {
    if (
      !browserContextMenu.value.visible ||
      browserContextMenu.value.tabId !== tab.id
    )
      return;
    const nextPosition = calculateBrowserContextMenuPosition(
      pointX,
      pointY,
      browserContextMenuSize(),
    );
    browserContextMenu.value = {
      ...browserContextMenu.value,
      left: nextPosition.left,
      top: nextPosition.top,
    };
  });
}

type BrowserWebviewEvent = Event & {
  url?: string;
  title?: string;
  errorCode?: number;
  errorDescription?: string;
  validatedURL?: string;
  isMainFrame?: boolean;
};

type BrowserNewWindowEvent = Event & {
  url?: string;
  frameName?: string;
};

type BrowserConsoleMessageEvent = Event & {
  level?: number;
  message?: string;
  sourceId?: string;
  line?: number;
};

interface BrowserConsoleLogEntry {
  id: string;
  tabId: string;
  level: number;
  levelLabel: "log" | "info" | "warning" | "error" | "debug";
  message: string;
  sourceId?: string;
  line?: number;
  url?: string;
  title?: string;
  timestamp: string;
}

interface WebviewControlRequestPayload {
  id: string;
  action: string;
  args: Record<string, unknown>;
}

interface SidebarControlRequestPayload {
  id: string;
  action: string;
  args: Record<string, unknown>;
}

function sidebarControlSendResponse(
  id: string,
  ok: boolean,
  result?: unknown,
  errorMessage?: string,
) {
  if (!isElectronRuntime) return;
  window.ipcRenderer.send("agent:sidebar-control-response", {
    id,
    ok,
    result: cloneForIpc(result),
    error: errorMessage,
  });
}

function applyProjectSideTabPatch(
  tab: ProjectSideTab,
  patch: Partial<ProjectSideTab>,
) {
  const targets = new Set<ProjectSideTab>([tab]);
  const currentTab = projectSideTabs.value.find((item) => item.id === tab.id);
  if (currentTab) targets.add(currentTab);
  const sessionId =
    projectSideTabsSessionId.value ?? currentSession.value?.id ?? "";
  const cachedTab = sessionId
    ? projectSideSessionCaches.value[sessionId]?.tabs.find(
        (item) => item.id === tab.id,
      )
    : undefined;
  if (cachedTab) targets.add(cachedTab);

  for (const target of targets) {
    Object.assign(target, patch);
  }
}

function refreshBrowserTabState(
  tab: ProjectSideTab,
  options: { syncUrl?: boolean; url?: string; title?: string } = {},
) {
  const webview = browserWebview(tab.id);
  if (!webview) return;
  const shouldSyncUrl = options.syncUrl ?? true;
  const isReady = Boolean(tab.webviewReady);
  if (!isReady) {
    const patch: Partial<ProjectSideTab> = {
      loading: Boolean(tab.loading),
      canGoBack: false,
      canGoForward: false,
    };
    const nextUrl = options.url || tab.url || "";
    if (shouldSyncUrl && nextUrl && nextUrl !== "about:blank") {
      patch.url = nextUrl;
      patch.urlDraft = nextUrl;
    }
    const nextTitle = options.title || tab.title;
    if (nextTitle && nextTitle !== tab.title && nextTitle !== "about:blank") {
      patch.title = nextTitle;
    }
    applyProjectSideTabPatch(tab, patch);
    cacheCurrentProjectSideTabsState();
    return;
  }
  const url = options.url || webview.getURL?.() || tab.url || "";
  const title = options.title || webview.getTitle?.() || tab.title;
  const patch: Partial<ProjectSideTab> = {
    canGoBack: webview.canGoBack?.() ?? false,
    canGoForward: webview.canGoForward?.() ?? false,
  };
  if (shouldSyncUrl && url && url !== "about:blank") {
    patch.url = url;
    patch.urlDraft = url;
  }
  if (title && title !== tab.title && title !== "about:blank") {
    patch.title = title;
  }
  applyProjectSideTabPatch(tab, patch);
  cacheCurrentProjectSideTabsState();
}

function loadBrowserTab(
  tab: ProjectSideTab,
  value = tab.urlDraft ?? tab.url ?? "",
) {
  if (!isBrowserTab(tab)) return;
  const nextUrl = normalizeBrowserUrl(value);
  if (!nextUrl) return;
  const webview = browserWebview(tab.id);
  const isSameLoadedUrl = nextUrl === tab.url && nextUrl === tab.webviewSrc;
  applyProjectSideTabPatch(tab, {
    url: nextUrl,
    urlDraft: nextUrl,
    webviewSrc: nextUrl,
    loading: true,
  });
  if (isSameLoadedUrl && tab.webviewReady) {
    webview?.reload?.();
  }
  cacheCurrentProjectSideTabsState();
}

function goBrowserBack(tab: ProjectSideTab) {
  const webview = browserWebview(tab.id);
  if (webview?.canGoBack?.()) webview.goBack();
}

function goBrowserForward(tab: ProjectSideTab) {
  const webview = browserWebview(tab.id);
  if (webview?.canGoForward?.()) webview.goForward();
}

function reloadBrowserTab(tab: ProjectSideTab) {
  const webview = browserWebview(tab.id);
  if (!webview) return;
  if (tab.loading) {
    webview.stop?.();
    applyProjectSideTabPatch(tab, { loading: false });
    return;
  }
  webview.reload?.();
}

function reloadBrowserTabIgnoringCache(tab: ProjectSideTab) {
  const webview = browserWebview(tab.id);
  if (!webview) return;
  webview.reloadIgnoringCache?.();
}

function openBrowserUrlInNewTab(url: string, title?: string) {
  const normalized = normalizeBrowserUrl(url);
  if (!normalized) return;
  const tab = addProjectSideTab("browser", { url: normalized, title });
  if (!tab) return;
  cacheCurrentProjectSideTabsState();
}

async function openBrowserDomInEditor(
  webview: ElectronWebviewElement,
  params: BrowserContextMenuParams | null,
  editor: "vscode" | "cursor",
) {
  if (!params) throw new Error("缺少右键菜单参数");
  const projectRoot =
    contextProject.value?.rootPath || activeProjectSideRootPath.value;
  if (!projectRoot) throw new Error("当前会话没有关联项目");
  if (browserDomOpeningEditor.value) throw new Error("正在定位源码，请稍候");
  browserDomOpeningEditor.value = editor;
  const editorName = editor === "vscode" ? "VS Code" : "Cursor";
  const locatingToastId = toast.show(
    `AI 正在定位代码，定位后将用 ${editorName} 打开`,
    "info",
    90_000,
  );
  try {
    const payload = await getBrowserDomContextForSourceLocation(
      webview,
      params,
    );
    console.log("payload", payload);
    const located = await bridge.agent.locateBrowserDom({
      projectRoot,
      pageUrl: payload.url || browserContextUrl(params),
      pageTitle: payload.title,
      tag: payload.tag,
      selector: payload.selector,
      text: payload.text,
      outerHTML: payload.outerHTML,
      ancestorPath: payload.ancestorPath,
      componentName: payload.componentName,
      sourceFile: payload.sourceFile,
      sourceLine: payload.sourceLine,
      frameworkHints: payload.frameworkHints,
      attributes: payload.attributes,
    });
    console.log("located", located);
    await bridge.app.openFileAtLine({
      rootPath: projectRoot,
      filePath: located.filePath,
      line: located.line,
      app: editor,
    });
    toast.show(
      `${editorName} 已打开 ${located.filePath}:${located.line}`,
      "success",
    );
  } finally {
    toast.dismiss(locatingToastId);
    browserDomOpeningEditor.value = "";
  }
}

async function getBrowserDomContextForSourceLocation(
  webview: ElectronWebviewElement,
  params: BrowserContextMenuParams,
) {
  await installBrowserDomContextRecorder(webview);
  const cachedPayload = await readBrowserCachedDomContext(webview);
  if (isFreshBrowserDomContext(cachedPayload, params)) {
    return stripBrowserDomContextRuntimeFields(
      cachedPayload as BrowserDomContextPayload,
    );
  }
  return getBrowserDomContextAtPoint(webview, params);
}

async function performBrowserContextMenuAction(item: BrowserContextMenuItem) {
  if (item.id === "separator" || item.disabled) return;
  const tab = browserTabById(browserContextMenu.value.tabId);
  const params = browserContextMenu.value.params;
  const webview = tab ? browserWebview(tab.id) : null;
  hideBrowserContextMenu();
  if (!tab || !webview) return;

  try {
    if (item.id === "addDomToMainChat") {
      await addBrowserDomContextToMainChat(webview, params);
      return;
    }
    if (item.id === "openDomInVscode" || item.id === "openDomInCursor") {
      await openBrowserDomInEditor(
        webview,
        params,
        item.id === "openDomInVscode" ? "vscode" : "cursor",
      );
      return;
    }
    if (item.id === "back") {
      goBrowserBack(tab);
      return;
    }
    if (item.id === "forward") {
      goBrowserForward(tab);
      return;
    }
    if (item.id === "reload") {
      reloadBrowserTab(tab);
      return;
    }
    if (item.id === "reloadIgnoringCache") {
      reloadBrowserTabIgnoringCache(tab);
      return;
    }
    if (item.id === "openLinkNewTab") {
      openBrowserUrlInNewTab(params?.linkURL ?? "", params?.linkText);
      return;
    }
    if (item.id === "copyLink") {
      const text = params?.linkURL ?? "";
      if (text) await writeTextToClipboard(text);
      return;
    }
    if (item.id === "openImageNewTab") {
      openBrowserUrlInNewTab(params?.srcURL ?? "", "图片");
      return;
    }
    if (item.id === "copyImageUrl") {
      const text = params?.srcURL ?? "";
      if (text) await writeTextToClipboard(text);
      return;
    }
    if (item.id === "searchSelection") {
      const text = params?.selectionText?.trim() ?? "";
      if (text)
        openBrowserUrlInNewTab(
          `https://www.baidu.com/s?wd=${encodeURIComponent(text)}`,
          text,
        );
      return;
    }
    if (item.id === "cut") {
      webview.cut?.();
      return;
    }
    if (item.id === "copy") {
      webview.copy?.();
      return;
    }
    if (item.id === "paste") {
      webview.paste?.();
      return;
    }
    if (item.id === "selectAll") {
      webview.selectAll?.();
      return;
    }
    if (item.id === "print") {
      webview.print?.();
      return;
    }
    if (item.id === "viewSource") {
      const url =
        browserContextUrl(params) || tab.url || webview.getURL?.() || "";
      if (url && !url.startsWith("view-source:"))
        openBrowserUrlInNewTab(`view-source:${url}`, "网页源代码");
      return;
    }
    if (item.id === "inspect") {
      if (
        typeof params?.x === "number" &&
        typeof params?.y === "number" &&
        webview.inspectElement
      ) {
        webview.inspectElement(params.x, params.y);
      } else {
        webview.openDevTools?.();
      }
    }
  } catch (e) {
    toast.show(formatError(e), "error");
  }
}

function handleBrowserDidStartLoading(tab: ProjectSideTab) {
  applyProjectSideTabPatch(tab, { loading: true });
  refreshBrowserTabState(tab, { syncUrl: false });
}

function handleBrowserDidStopLoading(tab: ProjectSideTab) {
  applyProjectSideTabPatch(tab, { loading: false });
  refreshBrowserTabState(tab);
}

function handleBrowserDidFailLoad(
  tab: ProjectSideTab,
  event?: BrowserWebviewEvent,
) {
  applyProjectSideTabPatch(tab, { loading: false });
  refreshBrowserTabState(tab, { url: event?.validatedURL || event?.url });
  if (!event?.isMainFrame || event.errorCode === -3) return;
  const failedUrl = event.validatedURL || event.url || tab.url || "";
  const message = event.errorDescription || `加载失败：${failedUrl}`;
  toast.show(message, "error");
}

function handleBrowserNavigate(
  tab: ProjectSideTab,
  event?: BrowserWebviewEvent,
) {
  refreshBrowserTabState(tab, { url: event?.url });
}

function handleBrowserTitleUpdated(
  tab: ProjectSideTab,
  event?: BrowserWebviewEvent,
) {
  refreshBrowserTabState(tab, { syncUrl: false, title: event?.title });
}

function handleBrowserDomReady(tab: ProjectSideTab) {
  applyProjectSideTabPatch(tab, { webviewReady: true });
  refreshBrowserTabState(tab);
  const webview = browserWebview(tab.id);
  if (webview) void installBrowserDomContextRecorder(webview);
}

function handleBrowserConsoleMessage(
  tab: ProjectSideTab,
  event?: BrowserConsoleMessageEvent,
) {
  const payload = (event ?? {}) as BrowserConsoleMessageEvent;
  const message = browserConsoleMessageText(payload);
  if (!message) return;
  appendBrowserConsoleLog(tab.id, {
    level: typeof payload.level === "number" ? payload.level : 2,
    levelLabel: browserConsoleLogLevelLabel(payload.level),
    message,
    sourceId:
      typeof payload.sourceId === "string" ? payload.sourceId : undefined,
    line: typeof payload.line === "number" ? payload.line : undefined,
    url: tab.url || tab.webviewSrc || "",
    title: tab.title,
  });
}

function handleBrowserOpenNewTab(payload?: {
  url?: string;
  frameName?: string;
}) {
  const targetUrl = payload?.url?.trim();
  if (!targetUrl) return;
  openBrowserUrlInNewTab(targetUrl, payload?.frameName);
}

function handleBrowserNewWindow(event: BrowserNewWindowEvent) {
  event.preventDefault();
  const targetUrl = event.url?.trim();
  if (!targetUrl) return;
  openBrowserUrlInNewTab(targetUrl, event.frameName);
}

function projectSideTabTitle(tab: ProjectSideTab) {
  if (tab.title.trim()) return tab.title.trim();
  const sameTypeTabs = projectSideTabs.value.filter(
    (item) => item.type === tab.type,
  );
  const sameTypeIndex = sameTypeTabs.findIndex((item) => item.id === tab.id);
  const label = projectSideTabLabel(tab.type);
  return sameTypeIndex > 0
    ? t("agent.projectSideTabIndexed", { label, index: sameTypeIndex + 1 })
    : label;
}

function projectSideChatDisplayTitle(tab: ProjectSideTab) {
  const projectName = contextProject.value?.name.trim() ?? "";
  const parentSessionTitle = contextSessionTitle.value.trim();
  const childSessionTitle = projectSideTabTitle(tab);
  return [projectName, parentSessionTitle, childSessionTitle]
    .filter(Boolean)
    .join(" / ");
}

function updateSessionChildSession(
  parentSession: AgentSession,
  childSession: AgentChildSession,
): AgentSession {
  const childSessions = parentSession.childSessions?.some(
    (item) => item.id === childSession.id,
  )
    ? parentSession.childSessions.map((item) =>
        item.id === childSession.id ? childSession : item,
      )
    : [...(parentSession.childSessions ?? []), childSession];
  return {
    ...parentSession,
    childSessions,
    updatedAt: childSession.updatedAt,
  };
}

function updateCachedParentChildSession(
  parentSessionId: string,
  childSession: AgentChildSession,
) {
  // 该子会话刚被用户删除：正在收尾的回合（abort 后的 catch/finally）可能还会带着旧对象回写缓存，
  // 一旦写进去，切走再切回就会把已删除的子会话重新显示出来。这里直接丢弃这类回写。
  if (deletedChildSessionIds.has(childSession.id)) return;
  if (currentSession.value?.id === parentSessionId) {
    currentSession.value = updateSessionChildSession(
      currentSession.value,
      childSession,
    );
    sessionCache.set(parentSessionId, cloneSession(currentSession.value));
  } else {
    const cached = sessionCache.get(parentSessionId);
    if (cached) {
      sessionCache.set(
        parentSessionId,
        cloneSession(updateSessionChildSession(cached, childSession)),
      );
    }
  }

  const pendingSnapshot = sessionPendingSnapshots.get(parentSessionId);
  if (pendingSnapshot) {
    sessionPendingSnapshots.set(
      parentSessionId,
      cloneSession(updateSessionChildSession(pendingSnapshot, childSession)),
    );
  }
}

function updateCurrentChildSession(childSession: AgentChildSession) {
  const parentSession = currentSession.value;
  if (!parentSession) return;
  updateCachedParentChildSession(parentSession.id, childSession);
}

/**
 * 从父会话的**所有前端缓存**里摘掉一条子会话。
 *
 * 只改 `currentSession` 是不够的：主会话回合进行中时 `selectSession` 优先读
 * `sessionPendingSnapshots`（回合开始时的整份快照），切到别的会话再切回来，
 * 已删除的子会话就会从那份旧快照里被"复活"；随后用户再次删除，后端已无该子会话，
 * 只能报「会话不存在」，标签还关不掉。
 *
 * 因此删除子会话后必须同时清理：
 *   - `currentSession`：当前展示中的父会话；
 *   - `sessionCache`：切走时缓存的父会话副本；
 *   - `sessionPendingSnapshots`：回合进行中的快照（`selectSession` 的首选来源）；
 *   - `projectSideSessionCaches`：右侧标签列表缓存，否则它会被当作"已缓存的 tab"还原。
 */
function removeCachedParentChildSession(
  parentSessionId: string,
  childSessionId: string,
  options: { updatedAt?: string } = {},
) {
  // 登记为「已删除」：删除会让后端 abort 该子会话的回合，回合收尾时
  // （停止后立刻删除也会走到这里）还会带着旧对象回写缓存，这些写入必须被丢弃。
  deletedChildSessionIds.add(childSessionId);
  // 兜底上限：即使某个回合的 finally 因异常没跑到，集合也不会无限增长。
  if (deletedChildSessionIds.size > 200) {
    const oldest = deletedChildSessionIds.values().next().value;
    if (oldest) deletedChildSessionIds.delete(oldest);
  }
  const nextUpdatedAt = options.updatedAt;
  const strip = (session: AgentSession): AgentSession => ({
    ...session,
    childSessions: (session.childSessions ?? []).filter(
      (item) => item.id !== childSessionId,
    ),
    ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
  });

  if (currentSession.value?.id === parentSessionId) {
    currentSession.value = strip(currentSession.value);
  }

  const cached = sessionCache.get(parentSessionId);
  if (cached) sessionCache.set(parentSessionId, cloneSession(strip(cached)));

  const pendingSnapshot = sessionPendingSnapshots.get(parentSessionId);
  if (pendingSnapshot) {
    sessionPendingSnapshots.set(
      parentSessionId,
      cloneSession(strip(pendingSnapshot)),
    );
  }

  const sideCache = projectSideSessionCaches.value[parentSessionId];
  if (sideCache) {
    const tabs = sideCache.tabs.filter(
      (tab) => (tab.sessionId ?? tab.id) !== childSessionId,
    );
    if (tabs.length !== sideCache.tabs.length) {
      projectSideSessionCaches.value = {
        ...projectSideSessionCaches.value,
        [parentSessionId]: {
          ...sideCache,
          tabs,
          activeTabId: tabs.some((tab) => tab.id === sideCache.activeTabId)
            ? sideCache.activeTabId
            : (tabs[0]?.id ?? ""),
        },
      };
    }
  }
}

async function refreshSideChatAfterTurnFailure(
  parentSessionId: string,
  childSessionId: string,
  tabId: string,
) {
  // 子会话已被用户删除：标签和草稿都没了，这里不能再回读重建
  // （否则 getSession 拿回父会话、syncProjectSideTabsFromSession 会把标签又还原出来）。
  if (deletedChildSessionIds.has(childSessionId)) return;
  try {
    const refreshedParent = await bridge.agent.getSession(parentSessionId);
    if (!refreshedParent) return;
    sessionCache.set(refreshedParent.id, cloneSession(refreshedParent));
    if (currentSession.value?.id === refreshedParent.id) {
      currentSession.value = refreshedParent;
      syncProjectSideTabsFromSession(refreshedParent);
    }
    const refreshedChild = refreshedParent.childSessions?.find(
      (child) => child.id === childSessionId,
    );
    if (refreshedChild) {
      sideChatDraft(tabId).session = refreshedChild;
      updateCachedParentChildSession(parentSessionId, refreshedChild);
    }
  } catch {
    // 保留原始模型错误；刷新失败不应覆盖用户看到的错误。
  }
}

async function refreshParallelChatAfterTurnFailure(
  projectId: string,
  requirementId: string,
  tabId: string,
) {
  try {
    if (!projectId) return;
    const data = await bridge.agent.getParallelRequirements(projectId);
    const item = data.groups
      .flatMap((group) => group.items)
      .find((entry) => entry.id === requirementId);
    const refreshedChild = item?.parallelChildSession;
    if (!refreshedChild) return;
    parallelRequirementGroups.value = data.groups;
    sideChatDraft(tabId).session = refreshedChild;
  } catch {
    // 保留原始模型错误；刷新失败不应覆盖用户看到的错误。
  }
}

function startEditProjectSideTab(tab: ProjectSideTab) {
  // 重命名不受「模型进行中」限制：子会话 tab 永远可以编辑。
  // 与删除隔离：任一子会话/主会话在生成时，其它子会话仍可改名。
  if (tab.type !== "side_chat") return;
  projectSideTabTitleImeComposing.value = false;
  editingProjectSideTabId.value = tab.id;
  editingProjectSideTabTitle.value = projectSideTabTitle(tab);
  void nextTick(() => {
    const input = projectSideTabInputRefs.value[tab.id];
    input?.focus();
    input?.select();
  });
}

function handleProjectSideTabTitleCompositionStart() {
  projectSideTabTitleImeComposing.value = true;
}

function handleProjectSideTabTitleCompositionEnd() {
  projectSideTabTitleImeComposing.value = false;
}

function isProjectSideTabTitleImeKeydown(event: KeyboardEvent) {
  return (
    projectSideTabTitleImeComposing.value ||
    event.isComposing ||
    event.keyCode === 229
  );
}

function handleProjectSideTabTitleEnter(
  tab: ProjectSideTab,
  event: KeyboardEvent,
) {
  if (isProjectSideTabTitleImeKeydown(event)) return;
  event.preventDefault();
  void commitEditProjectSideTab(tab);
}

function setProjectSideTabInputRef(tabId: string, el: unknown) {
  projectSideTabInputRefs.value[tabId] =
    el instanceof HTMLInputElement ? el : null;
}

function cancelEditProjectSideTab() {
  projectSideTabTitleImeComposing.value = false;
  editingProjectSideTabId.value = "";
  editingProjectSideTabTitle.value = "";
}

async function commitEditProjectSideTab(tab: ProjectSideTab) {
  if (editingProjectSideTabId.value !== tab.id) return;
  const nextTitle = editingProjectSideTabTitle.value.trim();
  const previousTitle = projectSideTabTitle(tab);
  cancelEditProjectSideTab();
  if (!nextTitle || nextTitle === previousTitle) return;

  tab.title = nextTitle;
  const draft = sideChatDrafts.value[tab.id];
  if (draft?.session) {
    draft.session = { ...draft.session, title: nextTitle };
  }
  const parentSession = currentSession.value;
  if (!parentSession || !tab.sessionId) return;
  try {
    const updated = await bridge.agent.renameChildSession(
      parentSession.id,
      tab.sessionId,
      nextTitle,
    );
    tab.title = updated.title;
    if (draft) draft.session = updated;
    updateCurrentChildSession(updated);
  } catch (e) {
    tab.title = previousTitle;
    if (draft?.session) {
      draft.session = { ...draft.session, title: previousTitle };
    }
    error.value = formatError(e);
  }
}

function createSideChatDraft(): SideChatDraft {
  return {
    input: "",
    pendingAttachments: [],
    editingMessageId: null,
    editingAttachmentIds: [],
    pending: false,
    pendingStartedAt: 0,
    pendingSupplemented: false,
    pendingFinishing: false,
    session: null,
    creatingSessionPromise: null,
    error: "",
    composerHeight: SIDE_COMPOSER_HEIGHT_DEFAULT,
    turnFileChanges: [],
    currentRoundTokenUsage: undefined,
  };
}

function sideChatStream(tabId: string) {
  const existing = sideChatStreams.get(tabId);
  if (existing) return existing;
  const stream = useProcessStream();
  sideChatStreams.set(tabId, stream);
  return stream;
}

function moveSideChatStream(fromTabId: string, toTabId: string) {
  const stream = sideChatStreams.get(fromTabId);
  if (!stream || fromTabId === toTabId) return;
  sideChatStreams.delete(fromTabId);
  sideChatStreams.set(toTabId, stream);
}

function sideChatDraft(tabId: string) {
  if (!sideChatDrafts.value[tabId]) {
    sideChatDrafts.value[tabId] = createSideChatDraft();
  }
  return sideChatDrafts.value[tabId];
}

function createSideCliDraft(): SideCliDraft {
  return {
    input: "",
    pendingAttachments: [],
    composerHeight: SIDE_COMPOSER_HEIGHT_DEFAULT,
  };
}

function sideCliDraft(tabId: string) {
  if (!sideCliDrafts.value[tabId]) {
    sideCliDrafts.value[tabId] = createSideCliDraft();
  }
  return sideCliDrafts.value[tabId];
}

function setSideCliPanelRef(tabId: string, el: unknown) {
  // 不要用 `instanceof CliAgentPanel`：.vue 单文件组件导入后是对象而非构造函数，
  // instanceof 会抛 "Right-hand side of 'instanceof' is not callable"，导致挂载阶段崩溃。
  // 模板 ref 拿到的是组件公共实例（含 defineExpose 的 writePrompt）。
  sideCliPanelRefs.value[tabId] =
    el !== null && typeof el === "object" && "writePrompt" in el
      ? (el as InstanceType<typeof CliAgentPanel>)
      : null;
}

function sideCliComposerMinHeight(tabId: string) {
  return sideCliDraft(tabId).pendingAttachments.length
    ? COMPOSER_HEIGHT_WITH_ATTACHMENTS_MIN
    : COMPOSER_HEIGHT_MIN;
}

function handleSideCliComposerHeightChange(tabId: string, height: number) {
  const draft = sideCliDraft(tabId);
  // 不减小高度，避免用户正在输入时高度突然减小。
  if (height <= draft.composerHeight) return;
  draft.composerHeight = clampComposerHeightFor(
    height,
    sideChatPanelElement(tabId),
    sideCliComposerMinHeight(tabId),
  );
}

/** CLI 模式下子会话通过 slash 选中本地文件：加入该子会话 CLI 输入 */
function addCliSlashFileToSideChat(tabId: string, item: PendingAttachment) {
  const draft = sideCliDraft(tabId);
  draft.pendingAttachments = [...draft.pendingAttachments, item];
  void nextTick(() => {
    composerRef.value?.syncComposerHeight();
  });
}

async function handleSideCliFilesSelected(tabId: string, event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const files = inputEl.files;
  if (!files?.length) return;
  const draft = sideCliDraft(tabId);
  try {
    draft.pendingAttachments.push(
      ...(await readFilesAsAttachments(files, draft.pendingAttachments.length)),
    );
  } catch (e) {
    setSideChatError(tabId, formatError(e));
  } finally {
    inputEl.value = "";
  }
}

function removeSideCliAttachment(tabId: string, attachmentId: string) {
  const draft = sideCliDraft(tabId);
  const target = draft.pendingAttachments.find(
    (item) => item.id === attachmentId,
  );
  if (target?.previewUrl?.startsWith("blob:"))
    URL.revokeObjectURL(target.previewUrl);
  draft.pendingAttachments = draft.pendingAttachments.filter(
    (item) => item.id !== attachmentId,
  );
}

function handleSideCliPaste(tabId: string, event: ClipboardEvent) {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return;
  const files = extractClipboardFiles(clipboardData);
  if (!files.length) return;
  event.preventDefault();
  const draft = sideCliDraft(tabId);
  void readFilesAsAttachments(files, draft.pendingAttachments.length)
    .then((attachments) => {
      draft.pendingAttachments.push(...attachments);
    })
    .catch((e) => {
      setSideChatError(tabId, formatError(e));
    });
}

function handleSideCliKeydown(tabId: string, event: KeyboardEvent) {
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  if (isImeCompositionKeydown(event)) return;
  event.preventDefault();
  handleSideCliSend(tabId);
}

/** CLI 模式下子会话发送：把所有额外能力（附件、常用提示词、slash 等）转化成纯文本提示词，写入该子会话 CLI 终端 */
function handleSideCliSend(tabId: string, slashChips?: SlashChipMeta[]) {
  const draft = sideCliDraft(tabId);
  const content = draft.input.trim();
  const attachments = toMessageAttachments(draft.pendingAttachments);
  if (!content && !attachments.length && !slashChips?.length) return;
  // 显式内置工具指令：直接走当前项目内置能力兜底，不写入该子会话 CLI 终端。
  if (
    !attachments.length &&
    !slashChips?.length &&
    tryRouteCliBuiltinIntent(content)
  ) {
    draft.input = "";
    revokeAttachmentPreviews(draft.pendingAttachments);
    draft.pendingAttachments = [];
    return;
  }
  const parts: string[] = slashChipsToCliParts(slashChips);
  const promptText = [content, ...parts].filter(Boolean).join("\n");
  draft.input = "";
  revokeAttachmentPreviews(draft.pendingAttachments);
  draft.pendingAttachments = [];
  void buildCliPromptText(promptText, attachments)
    .then((prompt) => sideCliPanelRefs.value[tabId]?.writePrompt(prompt))
    .catch(() => void sideCliPanelRefs.value[tabId]?.writePrompt(promptText));
}

function sideChatTokenUsage(tabId: string): TokenUsage {
  return totalMessagesTokenUsage(sideChatDraft(tabId).session?.messages ?? []);
}
function sideChatTokenUsageTotal(tabId: string): TokenUsage {
  return totalMessagesTokenUsageTotal(
    sideChatDraft(tabId).session?.messages ?? [],
  );
}
function sideChatContentLength(tabId: string): number {
  return totalMessagesContentLength(
    sideChatDraft(tabId).session?.messages ?? [],
  );
}

function sideChatContextUsagePercent(tabId: string) {
  const contextLength =
    activeModel.value?.contextLength && activeModel.value.contextLength > 0
      ? activeModel.value.contextLength
      : DEFAULT_MODEL_CONTEXT_LENGTH;
  const usage = sideChatTokenUsage(tabId);
  const total = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  if (!contextLength) return 0;
  return Math.min(100, Math.round((total / contextLength) * 100));
}

function sideChatCurrentRoundTokenUsage(tabId: string): TokenUsage | undefined {
  return sideChatDraft(tabId).currentRoundTokenUsage;
}

function editableSideChatMessageId(tabId: string) {
  const draft = sideChatDraft(tabId);
  if (draft.pending) return "";
  return lastUserMessage(draft.session?.messages ?? [])?.id ?? "";
}

function sideChatProcessBlocks(tabId: string) {
  return sideChatStream(tabId).displayBlocks.value;
}

function sideChatLiveContent(tabId: string) {
  return sideChatStream(tabId).liveContent.value;
}

function sideChatModelRound(tabId: string) {
  return sideChatStream(tabId).modelRound.value;
}

function sideChatModelRoundMax(tabId: string) {
  return sideChatStream(tabId).modelRoundMax.value;
}

function sideChatPendingFileChanges(tabId: string) {
  return sideChatDraft(tabId).turnFileChanges;
}

async function refreshSideChatTurnFileChanges(tabId: string) {
  const draft = sideChatDraft(tabId);
  const sessionId = draft.session?.id;
  if (!sessionId) {
    draft.turnFileChanges = [];
    return;
  }
  try {
    draft.turnFileChanges = await bridge.agent.getTurnFileChanges(sessionId);
  } catch {
    draft.turnFileChanges = [];
  }
}

function setSideChatScrolledUp(tabId: string, scrolledUp: boolean) {
  sideChatUserScrolledUp.value = {
    ...sideChatUserScrolledUp.value,
    [tabId]: scrolledUp,
  };
}

function applySideChatScrollToBottom(
  tabId: string,
  el: HTMLElement,
  force = false,
) {
  if (!force && sideChatUserScrolledUp.value[tabId]) return;
  sideChatAutoScrolling.add(tabId);
  if (force) setSideChatScrolledUp(tabId, false);
  el.scrollTop = el.scrollHeight;
  window.setTimeout(() => {
    sideChatAutoScrolling.delete(tabId);
    if (isScrollNearBottom(el)) setSideChatScrolledUp(tabId, false);
  }, 400);
}

function scrollActiveSideChatToBottom(
  tabId: string,
  options: { force?: boolean } = {},
) {
  if (activeProjectSideTabId.value !== tabId) return;
  void nextTick(() => {
    const el = sideChatMessagesElement(tabId);
    if (!el) return;
    applySideChatScrollToBottom(tabId, el, options.force ?? false);
  });
}

function scrollActiveSideChatToBottomAfterRender(
  tabId: string,
  options: { force?: boolean } = {},
) {
  if (activeProjectSideTabId.value !== tabId) return;
  void nextTick(() => {
    scrollActiveSideChatToBottom(tabId, options);
    requestAnimationFrame(() => {
      scrollActiveSideChatToBottom(tabId, options);
      requestAnimationFrame(() => scrollActiveSideChatToBottom(tabId, options));
    });
  });
}

function scrollParallelSideChatToBottom(options: { force?: boolean } = {}) {
  const tabId = selectedParallelSideChatTab.value?.id;
  if (!tabId) return;
  void nextTick(() => {
    const el = parallelSideChatMessagesEl.value;
    if (!el) return;
    applySideChatScrollToBottom(tabId, el, options.force ?? false);
  });
}

function scrollParallelSideChatToBottomAfterRender(
  options: { force?: boolean } = {},
) {
  void nextTick(() => {
    scrollParallelSideChatToBottom(options);
    requestAnimationFrame(() => {
      scrollParallelSideChatToBottom(options);
      requestAnimationFrame(() => scrollParallelSideChatToBottom(options));
    });
  });
}

function activateProjectSideTab(tab: ProjectSideTab) {
  closeGlobalSearch();
  activeProjectSideTabId.value = tab.id;
  cacheCurrentProjectSideTabsState();
  if (tab.type === "side_chat") {
    scrollActiveSideChatToBottomAfterRender(tab.id);
  } else if (tab.type === "browser") {
    void nextTick(() => refreshBrowserTabState(tab));
  }
}

function syncProjectSideTabsFromSession(session: AgentSession | null) {
  if (!session) {
    projectSideTabsSessionId.value = null;
    projectSideTabs.value = [];
    activeProjectSideTabId.value = "";
    // 标签已全部销毁，批量删除确认不能留着（否则会在空列表上「删除 0 个」）。
    pendingDeleteProjectSideTabs.value = null;
    return;
  }

  const childSessions = (session.childSessions ?? []).filter(
    (childSession) => !childSession.archivedAt,
  );
  const cachedState = projectSideSessionCaches.value[session.id] ?? null;
  const childTabsById = new Map<string, ProjectSideTab>(
    childSessions.map((childSession) => [
      childSession.id,
      {
        id: childSession.id,
        type: "side_chat",
        title: childSession.title,
        sessionId: childSession.id,
      },
    ]),
  );
  const restoredTabs: ProjectSideTab[] = [];
  for (const cachedTab of cachedState?.tabs ?? []) {
    if (
      cachedTab.type === "terminal" ||
      cachedTab.type === "browser" ||
      cachedTab.type === "file_viewer" ||
      cachedTab.type === "code_editor"
    ) {
      restoredTabs.push(cloneProjectSideTab(cachedTab));
      continue;
    }
    const childSessionId = cachedTab.sessionId ?? cachedTab.id;
    const childTab = childTabsById.get(childSessionId);
    if (childTab) {
      restoredTabs.push(cloneProjectSideTab(childTab));
      childTabsById.delete(childSessionId);
    } else if (!cachedTab.sessionId) {
      restoredTabs.push(cloneProjectSideTab(cachedTab));
    }
  }
  restoredTabs.push(
    ...Array.from(childTabsById.values()).map(cloneProjectSideTab),
  );

  projectSideTabsSessionId.value = session.id;
  projectSideTabs.value = cachedState
    ? restoredTabs
    : Array.from(childTabsById.values()).map(cloneProjectSideTab);
  if (
    !projectSideTabs.value.some(
      (tab) => tab.id === pendingDeleteProjectSideTabId.value,
    )
  ) {
    pendingDeleteProjectSideTabId.value = null;
  }
  // 批量删除的确认弹窗同理：切会话后目标标签已换掉，残留弹窗会误删新会话的标签。
  if (pendingDeleteProjectSideTabs.value) {
    const alive = new Set(projectSideTabs.value.map((tab) => tab.id));
    const ids = pendingDeleteProjectSideTabs.value.ids.filter((id) =>
      alive.has(id),
    );
    pendingDeleteProjectSideTabs.value = ids.length
      ? { ...pendingDeleteProjectSideTabs.value, ids }
      : null;
  }
  for (const tab of projectSideTabs.value) {
    if (tab.type === "side_chat" && !tab.sessionId) sideChatDraft(tab.id);
  }
  for (const childSession of childSessions) {
    const previousDraft =
      sideChatDrafts.value[childSession.id] ?? createSideChatDraft();
    // 不要整体替换 draft 对象。
    // 子会话请求进行中切换主会话时，selectSession -> syncProjectSideTabsFromSession
    // 如果替换了 sideChatDrafts[childSession.id]，发送函数 finally 里设置 pending=false
    // 会落在旧对象上，当前界面读取的新对象会一直 pending=true，表现为模型已返回但仍在 loading。
    // 同时，如果 draft 正在 pending，不能用从磁盘/缓存加载出来的旧 childSession 覆盖它：
    // 用户消息已经乐观追加到了 draft.session 中，切换主会话再切回来时旧 session 可能还没包含这条 user，
    // 覆盖后就会出现“用户提问短暂消失，等模型返回后又出现”的闪烁。
    if (!previousDraft.pending) {
      previousDraft.session = childSession;
      previousDraft.currentRoundTokenUsage = undefined;
    } else if (!previousDraft.session) {
      previousDraft.session = childSession;
    } else if (
      childSession.updatedAt.localeCompare(previousDraft.session.updatedAt) > 0
    ) {
      previousDraft.session = childSession;
    }
    sideChatDrafts.value[childSession.id] = previousDraft;
  }
  const cachedActiveTabId = cachedState?.activeTabId ?? "";
  if (
    !projectSideTabs.value.some(
      (tab) => tab.id === activeProjectSideTabId.value,
    )
  ) {
    activeProjectSideTabId.value = projectSideTabs.value.some(
      (tab) => tab.id === cachedActiveTabId,
    )
      ? cachedActiveTabId
      : (projectSideTabs.value[0]?.id ?? "");
  }
  const activeTab = projectSideTabs.value.find(
    (tab) => tab.id === activeProjectSideTabId.value,
  );
  if (projectSidePanelOpen.value && activeTab?.type === "side_chat") {
    scrollActiveSideChatToBottomAfterRender(activeTab.id);
  }
  cacheCurrentProjectSideTabsState();
}

async function ensureSideChatSession(
  tab: ProjectSideTab,
  draft: SideChatDraft,
) {
  if (draft.session) return draft.session;
  if (draft.creatingSessionPromise) return draft.creatingSessionPromise;
  const parentSession = currentSession.value;
  if (!parentSession) throw new Error(t("agent.selectSessionFirst"));

  const oldTabId = tab.id;
  const createPromise = bridge.agent
    .createChildSession(parentSession.id, projectSideTabTitle(tab))
    .then((childSession) => {
      tab.id = childSession.id;
      tab.sessionId = childSession.id;
      moveSideChatStream(oldTabId, childSession.id);
      if (oldTabId !== childSession.id) delete sideChatDrafts.value[oldTabId];
      sideChatDrafts.value[childSession.id] = draft;
      activeProjectSideTabId.value = childSession.id;
      draft.session = childSession;
      draft.creatingSessionPromise = null;
      updateCurrentChildSession(childSession);
      cacheCurrentProjectSideTabsState();
      return childSession;
    })
    .catch((e) => {
      draft.creatingSessionPromise = null;
      throw e;
    });

  draft.creatingSessionPromise = createPromise;
  return createPromise;
}

function handleEditSideChatMessage(tab: ProjectSideTab, message: ChatMessage) {
  const draft = sideChatDraft(tab.id);
  if (message.id !== editableSideChatMessageId(tab.id)) return;
  draft.editingMessageId = message.id;
  draft.input = message.content;
  revokeAttachmentPreviews(draft.pendingAttachments);
  // 编辑子会话已有提问：同样把该消息的附件回填进输入框。
  draft.pendingAttachments = toPendingAttachments(message.attachments);
  draft.editingAttachmentIds = (message.attachments ?? []).map(
    (item) => item.id,
  );
  clearChatTextSelection();
}

async function sendSideChatMessage(
  tab: ProjectSideTab,
  slashChips?: SlashChipMeta[],
  /**
   * 超时卡片补选时用的一段文本。
   *
   * 传了它就**不碰输入框**（不清空、不动待发附件）：用户可能正在这个侧栏里打字，
   * 点一下过期卡片不应该把他手上的草稿清掉。这条消息直接发出去。
   */
  overrideContent?: string,
) {
  const draft = sideChatDraft(tab.id);
  const fromOverride = typeof overrideContent === "string";
  const content = fromOverride ? (overrideContent ?? "").trim() : draft.input.trim();
  if (!content && !draft.pendingAttachments.length && !slashChips?.length)
    return;
  if (draft.pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }

  setSideChatError(tab.id, "");
  const attachments = fromOverride
    ? []
    : toMessageAttachments(draft.pendingAttachments);
  const editingMessageId = fromOverride ? null : draft.editingMessageId;
  if (!fromOverride) {
    draft.input = "";
    draft.editingMessageId = null;
    draft.editingAttachmentIds = [];
    revokeAttachmentPreviews(draft.pendingAttachments);
    draft.pendingAttachments = [];
  }

  const sendOnce = async (
    allowRecoverMissingSession: boolean,
  ): Promise<void> => {
    const parentSession = currentSession.value;
    if (!parentSession) throw new Error(t("agent.selectSessionFirst"));
    const session = await ensureSideChatSession(tab, draft);
    const stream = sideChatStream(session.id);
    stream.reset();
    draft.turnFileChanges = [];
    draft.currentRoundTokenUsage = undefined;
    const originalMessage = editingMessageId
      ? session.messages.find((message) => message.id === editingMessageId)
      : null;
    if (editingMessageId && !originalMessage)
      throw new Error(AgentErrors.SESSION_NOT_FOUND);
    const optimisticUserMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content,
      createdAt: new Date().toISOString(),
      // 编辑重发以输入框为准（附件已回填，见 handleEditSideChatMessage）。
      attachments: attachments.length ? attachments : undefined,
      slashChips: slashChips?.length ? slashChips : originalMessage?.slashChips,
    };
    draft.session = {
      ...session,
      messages: editingMessageId
        ? replaceMessageTail(
            session.messages,
            editingMessageId,
            optimisticUserMessage,
          )
        : [...session.messages, optimisticUserMessage],
      updatedAt: optimisticUserMessage.createdAt,
    };
    // 用户消息乐观追加后，立即同步到当前/缓存中的父 session。
    // 否则子会话请求进行中切换主会话再切回来时，selectSession 会从 sessionCache/磁盘恢复旧 childSession，
    // 造成刚问的问题短暂消失，直到模型返回 updated 后才重新出现。
    updateCachedParentChildSession(parentSession.id, draft.session);
    scrollActiveSideChatToBottom(session.id);

    const payload = {
      content,
      // 与主会话一致：显式传数组，用户删掉的附件要真正清空（undefined 会被后端当「沿用原附件」）。
      attachments,
      locale: getAgentPromptLocale(),
      trustDepth: trustDepth.value,
      slashChips: slashChips?.length ? slashChips : originalMessage?.slashChips,
    };

    console.log("editingMessageId", editingMessageId);
    console.log("parentSession", parentSession);
    console.log("session", session);
    console.log("payload", payload);
    try {
      if (requestedAbortSessionIds.has(session.id))
        throw new Error(AgentErrors.ABORTED);
      const updated = editingMessageId
        ? await bridge.agent.editLastChildSessionMessage(
            parentSession.id,
            session.id,
            editingMessageId,
            payload,
          )
        : await bridge.agent.sendChildSessionMessage(
            parentSession.id,
            session.id,
            payload,
          );

      console.log("updated", updated);

      draft.session = updated;
      emit("agent-reply-completed", updated.id);
      draft.currentRoundTokenUsage = lastMessageTokenUsage(updated.messages);
      updateCachedParentChildSession(parentSession.id, updated);
      scrollActiveSideChatToBottom(updated.id);
      // 追问建议旁路推断：归属是「主会话的这条子会话」，主进程据此回写 childSessions。
      // 结果还要同步进主会话缓存，否则用户切走再切回来按钮就消失了。
      void refreshFollowUpsForSideSession({
        session: updated,
        childSessionId: updated.id,
        apply: (next) => {
          draft.session = next;
          updateCachedParentChildSession(parentSession.id, next);
        },
      });
    } catch (e) {
      if (
        allowRecoverMissingSession &&
        !editingMessageId &&
        isSessionNotFoundError(e) &&
        // 这条子会话刚被用户删掉：不再重建（重建等于把用户删掉的会话又"复活"一次），
        // 直接按失败处理，让标签随删除流程一起消失。
        !deletedChildSessionIds.has(session.id)
      ) {
        const refreshedParent = await bridge.agent.getSession(parentSession.id);
        if (refreshedParent) {
          currentSession.value = refreshedParent;
          sessionCache.set(refreshedParent.id, cloneSession(refreshedParent));
        }
        // 如果本地仍拿着一个已不存在的空子会话引用，重建一个新的子会话并重试本次发送，
        // 避免用户输入因为“会话不存在”丢失。
        draft.session = null;
        draft.creatingSessionPromise = null;
        tab.sessionId = undefined;
        return sendOnce(false);
      }
      throw e;
    }
  };

  try {
    draft.pending = true;
    // 计时起点与 pending 同期建立：与 `draft.pending` 同源，面板重建也能沿用。
    draft.pendingStartedAt = Date.now();
    // 新一轮从干净状态开始：上一轮的「已补充 / 正在收尾」不能带进这一轮。
    draft.pendingSupplemented = false;
    draft.pendingFinishing = false;
    await sendOnce(true);
  } catch (e) {
    const parentSessionId = currentSession.value?.id;
    const childSessionId = draft.session?.id || tab.sessionId;
    // 中止（点停止）与失败都必须回读磁盘：发送时前端乐观追加的 user 消息用的是本地临时 id，
    // 后端落盘的是它自己生成的 id。若中止后只保留乐观消息，界面就会拿着不存在的 id 去删除/编辑，
    // 后端按 id 查找失败即报「会话不存在」。
    if (parentSessionId && childSessionId) {
      await refreshSideChatAfterTurnFailure(
        parentSessionId,
        childSessionId,
        tab.id,
      );
    }
    if (!isAbortedError(e)) {
      setSideChatError(tab.id, formatError(e));
    }
  } finally {
    if (draft.session?.id) requestedAbortSessionIds.delete(draft.session.id);
    // 本轮已彻底结束：被删子会话的迟到回写不可能再出现，撤销「已删除」登记。
    if (draft.session?.id) deletedChildSessionIds.delete(draft.session.id);
    if (tab.sessionId) deletedChildSessionIds.delete(tab.sessionId);
    draft.pending = false;
    // 维持「起点有效 ⟺ pending 为真」的不变量：本轮已结束，起点不再有意义。
    draft.pendingStartedAt = 0;
    // 干预结论态同样只活一轮。
    draft.pendingSupplemented = false;
    draft.pendingFinishing = false;
  }
}

/**
 * 侧栏子会话里点了「已超时」的 ask-me 卡片：把这次选择当一条新消息发出去。
 *
 * 单独包一层而不是直接在模板里 `sendSideChatMessage(tab, undefined, text)`：
 * 第二个参数是 slashChips，传 undefined 容易被后面的人误读成「忘了传」。
 */
async function continueSideChat(tab: ProjectSideTab, text: string) {
  const content = text.trim();
  if (!content) return;
  await sendSideChatMessage(tab, undefined, content);
}

async function stopSideChatMessage(tabId: string) {
  const draft = sideChatDraft(tabId);
  const sessionId = draft.session?.id;
  if (!sessionId) return;
  requestedAbortSessionIds.add(sessionId);
  // 子会话同样先清理前端 pending UI，立即移除“正在处理”卡片。
  clearSideChatPendingUi(tabId);
  try {
    await bridge.agent.abortMessage(sessionId);
  } catch (e) {
    requestedAbortSessionIds.delete(sessionId);
    if (isAbortedError(e)) return;
    setSideChatError(tabId, formatError(e));
  }
}

/**
 * 子会话（并行需求卡 / 侧栏子会话）里点「补充提示词」。
 *
 * 与主会话同一套语义：不中断循环，内容在下一次模型调用前注入。
 * 差异只在结论态存哪：主会话按 sessionId 存进账本，子会话存进 draft
 * （面板会随标签切换重建，draft 才是跨实例的）。
 */
async function requestSideChatTurnSupplement(
  tabId: string,
  text: string,
  images?: MessageAttachment[],
): Promise<boolean> {
  const draft = sideChatDraft(tabId);
  const sessionId = draft.session?.id;
  if (!sessionId || (!text.trim() && !images?.length)) return false;
  try {
    const ack = await bridge.agent.injectTurnSupplement(sessionId, text, images);
    if (!ack?.queued) {
      toast.show(t("agent.turnSupplementNotRunning"), "info");
      return false;
    }
    draft.pendingSupplemented = true;
    toast.show(t("agent.turnSupplementQueued"), "success");
    return true;
  } catch (e) {
    toast.show(formatError(e), "error");
    return false;
  }
}

/** 子会话里点「立即结束」：同主会话，让模型直接收尾给结论。 */
async function requestSideChatTurnFinish(tabId: string): Promise<boolean> {
  const draft = sideChatDraft(tabId);
  const sessionId = draft.session?.id;
  if (!sessionId) return false;
  try {
    const ack = await bridge.agent.requestFinishTurn(sessionId);
    if (!ack?.queued) {
      toast.show(t("agent.turnFinishNotRunning"), "info");
      return false;
    }
    draft.pendingFinishing = true;
    return true;
  } catch (e) {
    toast.show(formatError(e), "error");
    return false;
  }
}

/**
 * 并行需求卡那两个按钮的处理器。
 *
 * 模板里不能写成内联箭头函数：那里 `selectedParallelSideChatTab` 的类型是可能为
 * null 的（外层的 v-if 不被模板类型检查认作收窄），内联箭头会直接把 `.id` 判成错误。
 * 这里在函数体里自己判空，模板只引用稳定的函数引用 —— 顺便也避免每次渲染都新建闭包。
 */
const parallelTurnSupplementHandler = (
  text: string,
  images?: MessageAttachment[],
) => {
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return Promise.resolve(false);
  return requestSideChatTurnSupplement(tab.id, text, images);
};
const parallelTurnFinishHandler = () => {
  const tab = selectedParallelSideChatTab.value;
  if (!tab) return Promise.resolve(false);
  return requestSideChatTurnFinish(tab.id);
};

async function handleSideChatFilesSelected(tabId: string, event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const files = inputEl.files;
  if (!files?.length) return;
  const draft = sideChatDraft(tabId);
  try {
    draft.pendingAttachments.push(
      ...(await readFilesAsAttachments(files, draft.pendingAttachments.length)),
    );
  } catch (e) {
    draft.error = formatError(e);
  } finally {
    inputEl.value = "";
  }
}

function removeSideChatAttachment(tabId: string, attachmentId: string) {
  if (
    isParallelRequirementQueueRunning.value &&
    tabId.startsWith("parallel-requirement-")
  )
    return;
  const draft = sideChatDraft(tabId);
  const target = draft.pendingAttachments.find(
    (item) => item.id === attachmentId,
  );
  if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
  draft.pendingAttachments = draft.pendingAttachments.filter(
    (item) => item.id !== attachmentId,
  );
}

function handleSideChatPaste(tabId: string, event: ClipboardEvent) {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return;
  const files = extractClipboardFiles(clipboardData);
  if (!files.length) return;
  event.preventDefault();
  const draft = sideChatDraft(tabId);
  void readFilesAsAttachments(files, draft.pendingAttachments.length)
    .then((attachments) => {
      draft.pendingAttachments.push(...attachments);
    })
    .catch((e) => {
      setSideChatError(tabId, formatError(e));
    });
}

function handleSendSideChat(tab: ProjectSideTab, slashChips?: SlashChipMeta[]) {
  // 并发限制按会话判定：仅当该子会话自身正在生成时拦截。
  // 同一项目内的主会话或其它子会话正在运行不再阻塞，可同时执行。
  // 此处兜住回车路径（handleSideChatKeydown → 这里）。
  if (sideChatDraft(tab.id).pending) {
    toast.show(t("agent.sessionGenerating"), "info");
    return;
  }
  runSideChatWithContextLimitWarning(tab.id, () =>
    sendSideChatMessage(tab, slashChips),
  );
}

function handleSideChatKeydown(tab: ProjectSideTab, event: KeyboardEvent) {
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  if (isImeCompositionKeydown(event)) return;
  event.preventDefault();
  handleSendSideChat(tab);
}

function addProjectSideTab(
  type: ProjectSideTabType,
  options: { url?: string; title?: string } = {},
) {
  // if (isCurrentConversationBusy.value) {
  //   toast.show("模型进行中，此功能不可用", "info");
  //   showProjectSideTabMenu.value = false;
  //   return null;
  // }
  const sameTypeCount = projectSideTabs.value.filter(
    (tab) => tab.type === type,
  ).length;
  const defaultTitle = sameTypeCount
    ? `${projectSideTabLabel(type)} ${sameTypeCount + 1}`
    : projectSideTabLabel(type);
  const initialBrowserUrl =
    type === "browser"
      ? normalizeBrowserUrl(options.url ?? "https://www.baidu.com")
      : "";
  const tab: ProjectSideTab = {
    id: crypto.randomUUID(),
    type,
    title: options.title?.trim() || defaultTitle,
    ...(type === "browser"
      ? {
          url: initialBrowserUrl,
          urlDraft: initialBrowserUrl,
          webviewSrc: initialBrowserUrl,
          canGoBack: false,
          canGoForward: false,
          loading: true,
          webviewReady: false,
          browserAspectRatio: "auto",
        }
      : {}),
  };
  projectSideTabs.value.push(tab);
  if (type === "side_chat") {
    const draft = sideChatDraft(tab.id);
    void ensureSideChatSession(tab, draft).catch((e) => {
      draft.error = formatError(e);
    });
  }
  activateProjectSideTab(tab);
  showProjectSideTabMenu.value = false;
  return tab;
}

function requestCloseProjectSideTab(tab: ProjectSideTab) {
  // 删除受两条规则约束：
  //   - 子会话：只受「该子会话自身是否进行中」约束，其它子会话/主会话在生成时不影响本标签删除；
  //   - 终端/浏览器/文件解析/代码编辑器：任何时间都可删除，不受模型进行中约束。
  if (isProjectSideTabCloseDisabled(tab)) return;
  pendingDeleteProjectSideTabId.value = tab.id;
}

function cancelDeleteProjectSideTab() {
  pendingDeleteProjectSideTabId.value = null;
}

async function confirmDeleteProjectSideTab() {
  const tabId = pendingDeleteProjectSideTabId.value;
  if (!tabId) return;
  pendingDeleteProjectSideTabId.value = null;
  await closeProjectSideTab(tabId);
}

async function closeProjectSideTab(tabId: string) {
  const index = projectSideTabs.value.findIndex((tab) => tab.id === tabId);
  if (index === -1) return;
  const tab = projectSideTabs.value[index];
  // 父会话以「这批标签的归属会话」为准（切换会话的瞬间可能还没同步到 currentSession）。
  const parentSessionId =
    projectSideTabsSessionId.value ?? currentSession.value?.id ?? "";
  if (tab.type === "side_chat" && tab.sessionId && parentSessionId) {
    try {
      await bridge.agent.deleteChildSession(parentSessionId, tab.sessionId);
    } catch (e) {
      // 后端已不存在该子会话（例如上一次删除已成功、界面却因缓存回滚又把标签显示回来）：
      // 视为删除成功，继续走关闭流程，避免标签因为「会话不存在」永远关不掉。
      if (!isSessionNotFoundError(e)) {
        error.value = formatError(e);
        return;
      }
    }
    // 主会话回合进行中时，selectSession 优先读 sessionPendingSnapshots，
    // 只改 currentSession 会让切走再切回把子会话"复活"，所以这里统一清理全部前端缓存。
    removeCachedParentChildSession(parentSessionId, tab.sessionId, {
      updatedAt: new Date().toISOString(),
    });
    archivedSessionDetailCache.delete(tab.sessionId);
  }
  const draft = sideChatDrafts.value[tabId];
  if (draft) {
    revokeAttachmentPreviews(draft.pendingAttachments);
    delete sideChatDrafts.value[tabId];
  }
  const cliDraft = sideCliDrafts.value[tabId];
  if (cliDraft) {
    revokeAttachmentPreviews(cliDraft.pendingAttachments);
    delete sideCliDrafts.value[tabId];
  }
  delete sideCliPanelRefs.value[tabId];
  if (tab.type === "browser") {
    delete browserWebviewEls.value[tabId];
    const { [tabId]: _browserLogs, ...nextLogs } = browserConsoleLogs.value;
    browserConsoleLogs.value = nextLogs;
  }
  if (editingProjectSideTabId.value === tabId) cancelEditProjectSideTab();
  sideChatStreams.delete(tabId);
  projectSideTabs.value = projectSideTabs.value.filter(
    (tab) => tab.id !== tabId,
  );
  if (activeProjectSideTabId.value === tabId) {
    const nextTab =
      projectSideTabs.value[Math.min(index, projectSideTabs.value.length - 1)];
    if (nextTab) {
      activateProjectSideTab(nextTab);
    } else {
      activeProjectSideTabId.value = "";
    }
  }
}

/* ------------------------------------------------------------------ *
 * 侧栏标签：拖拽排序
 * ------------------------------------------------------------------ */

/**
 * 拖拽排序。
 *
 * 约定：
 * - 只在 `dragend`/`drop` 时重排一次数组，拖动过程中只更新落点指示线，
 *   避免每帧重排导致 v-for 的 key 抖动、终端面板与 webview 被卸载重建；
 * - 落点由鼠标相对目标标签的水平中线决定（左半区插到前面，右半区插到后面），
 *   与常见浏览器标签栏一致。
 */
function handleProjectSideTabDragStart(tab: ProjectSideTab, event: DragEvent) {
  // 重命名输入态下不进入拖拽，否则会抢走输入框的文本选择。
  if (editingProjectSideTabId.value === tab.id) {
    event.preventDefault();
    return;
  }
  // 从关闭/重命名小按钮上按下时按普通点击处理，不进入拖拽。
  if (
    event.target instanceof Element &&
    event.target.closest(".project-side-tab-close, .project-side-tab-edit")
  ) {
    event.preventDefault();
    return;
  }
  draggingProjectSideTabId.value = tab.id;
  projectSideTabDropTarget.value = null;
  hideProjectSideTabContextMenu();
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    // 只写自定义 MIME：避免把标签 id 当作纯文本拖进输入框 / 文档编辑器里。
    event.dataTransfer.setData("application/x-project-side-tab", tab.id);
  }
}

function handleProjectSideTabDragOver(tab: ProjectSideTab, event: DragEvent) {
  const draggingId = draggingProjectSideTabId.value;
  if (!draggingId || draggingId === tab.id) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  const rect = (
    event.currentTarget as HTMLElement | null
  )?.getBoundingClientRect();
  const after = rect ? event.clientX > rect.left + rect.width / 2 : false;
  const current = projectSideTabDropTarget.value;
  if (current && current.id === tab.id && current.after === after) return;
  projectSideTabDropTarget.value = { id: tab.id, after };
}

function handleProjectSideTabDrop(event: DragEvent) {
  event.preventDefault();
  const draggingId = draggingProjectSideTabId.value;
  const target = projectSideTabDropTarget.value;
  draggingProjectSideTabId.value = "";
  projectSideTabDropTarget.value = null;
  if (!draggingId || !target || draggingId === target.id) return;

  const tabs = [...projectSideTabs.value];
  const fromIndex = tabs.findIndex((tab) => tab.id === draggingId);
  if (fromIndex === -1) return;
  if (!tabs.some((tab) => tab.id === target.id)) return;
  const [moved] = tabs.splice(fromIndex, 1);
  // splice 之后目标下标可能前移一位，用「插入位置」重新算一次。
  let insertAt = tabs.findIndex((tab) => tab.id === target.id);
  if (insertAt === -1) insertAt = tabs.length;
  if (target.after) insertAt += 1;
  tabs.splice(insertAt, 0, moved);
  projectSideTabs.value = tabs;
}

function handleProjectSideTabDragEnd() {
  draggingProjectSideTabId.value = "";
  projectSideTabDropTarget.value = null;
}

/**
 * 拖到标签条空白处或标签之间的缝隙时，按鼠标 x 找到最近的插入点。
 *
 * 这里只在事件目标是容器本身时生效：标签上的 dragover 会冒泡上来，
 * 若不判断就会把「插到某个标签前面」覆盖掉。
 */
function handleProjectSideTabsContainerDragOver(event: DragEvent) {
  if (event.target !== event.currentTarget) return;
  if (!draggingProjectSideTabId.value) return;
  event.preventDefault();
  const container = event.currentTarget as HTMLElement;
  const tabEls = Array.from(
    container.querySelectorAll<HTMLElement>(".project-side-tab"),
  );
  if (!tabEls.length) return;
  let next: { id: string; after: boolean } | null = null;
  for (const el of tabEls) {
    const id = el.dataset.tabId ?? "";
    if (!id) continue;
    const rect = el.getBoundingClientRect();
    if (event.clientX < rect.left + rect.width / 2) {
      next = { id, after: false };
      break;
    }
  }
  if (!next) {
    const lastEl = tabEls[tabEls.length - 1];
    const lastId = lastEl.dataset.tabId ?? "";
    if (!lastId) return;
    next = { id: lastId, after: true };
  }
  const current = projectSideTabDropTarget.value;
  if (current && current.id === next.id && current.after === next.after) return;
  projectSideTabDropTarget.value = next;
}

/** 拖动时是否把落点线画在该标签左侧（用于模板里的 class）。 */
function isProjectSideTabDropBefore(tab: ProjectSideTab) {
  const target = projectSideTabDropTarget.value;
  return Boolean(target && target.id === tab.id && !target.after);
}

function isProjectSideTabDropAfter(tab: ProjectSideTab) {
  const target = projectSideTabDropTarget.value;
  return Boolean(target && target.id === tab.id && target.after);
}

/* ------------------------------------------------------------------ *
 * 侧栏标签：右键菜单
 * ------------------------------------------------------------------ */

const PROJECT_SIDE_TAB_CONTEXT_MENU_WIDTH = 208;
const PROJECT_SIDE_TAB_CONTEXT_MENU_HEIGHT = 172;

function showProjectSideTabContextMenu(tab: ProjectSideTab, event: MouseEvent) {
  // 重命名输入态下保留浏览器原生右键菜单（复制 / 粘贴 / 全选）。
  if (editingProjectSideTabId.value === tab.id) return;
  event.preventDefault();
  event.stopPropagation();
  showProjectSideTabMenu.value = false;
  hideProjectSideButtonTooltip();
  const margin = 8;
  const viewportWidth =
    typeof window === "undefined" ? 1200 : window.innerWidth;
  const viewportHeight =
    typeof window === "undefined" ? 800 : window.innerHeight;
  const left = Math.min(
    Math.max(event.clientX, margin),
    Math.max(
      margin,
      viewportWidth - PROJECT_SIDE_TAB_CONTEXT_MENU_WIDTH - margin,
    ),
  );
  const top = Math.min(
    Math.max(event.clientY, margin),
    Math.max(
      margin,
      viewportHeight - PROJECT_SIDE_TAB_CONTEXT_MENU_HEIGHT - margin,
    ),
  );
  projectSideTabContextMenu.value = {
    visible: true,
    tabId: tab.id,
    left,
    top,
  };
}

function hideProjectSideTabContextMenu() {
  if (!projectSideTabContextMenu.value.visible) return;
  projectSideTabContextMenu.value = {
    ...projectSideTabContextMenu.value,
    visible: false,
    tabId: "",
  };
}

const contextMenuProjectSideTab = computed(() => {
  const tabId = projectSideTabContextMenu.value.tabId;
  if (!tabId) return null;
  return projectSideTabs.value.find((tab) => tab.id === tabId) ?? null;
});

/**
 * 标签列表变化（切会话、删标签）后，右键菜单指向的标签可能已经不在了：
 * 菜单留在屏幕上会显示成三个禁用项，直接收起。
 */
watch(
  () => projectSideTabs.value.map((tab) => tab.id).join("|"),
  () => {
    if (
      projectSideTabContextMenu.value.visible &&
      !projectSideTabs.value.some(
        (tab) => tab.id === projectSideTabContextMenu.value.tabId,
      )
    ) {
      hideProjectSideTabContextMenu();
    }
    if (
      draggingProjectSideTabId.value &&
      !projectSideTabs.value.some(
        (tab) => tab.id === draggingProjectSideTabId.value,
      )
    ) {
      handleProjectSideTabDragEnd();
    }
  },
);

/** 右键菜单里「删除右侧所有」的目标（不含当前标签，只取右侧）。 */
const projectSideTabsToRight = computed(() => {
  const tab = contextMenuProjectSideTab.value;
  if (!tab) return [] as ProjectSideTab[];
  const index = projectSideTabs.value.findIndex((item) => item.id === tab.id);
  if (index === -1) return [] as ProjectSideTab[];
  return projectSideTabs.value.slice(index + 1);
});

/** 右键菜单里「删除其他所有」的目标（所有非当前标签）。 */
const projectSideOtherTabs = computed(() => {
  const tab = contextMenuProjectSideTab.value;
  if (!tab) return [] as ProjectSideTab[];
  return projectSideTabs.value.filter((item) => item.id !== tab.id);
});

/** 右键菜单里「删除全部」的目标（含当前标签）。 */
const projectSideAllTabs = computed(() => projectSideTabs.value);

/** 右键菜单「删除当前 tab」是否可用（子会话进行中时与关闭按钮同一约束）。 */
const canDeleteContextMenuTab = computed(() => {
  const tab = contextMenuProjectSideTab.value;
  if (!tab) return false;
  return !isProjectSideTabCloseDisabled(tab);
});

/**
 * 同一批标签里可删的与需跳过的。
 *
 * 正在执行的子会话不能删（删除会中断任务），批量删除时跳过它们而不是整体禁用，
 * 否则「删除其他所有」会因为其中一个在跑而完全不可用。
 */
function splitDeletableProjectSideTabs(tabs: ProjectSideTab[]) {
  const deletable: ProjectSideTab[] = [];
  let skipped = 0;
  for (const tab of tabs) {
    if (isProjectSideTabCloseDisabled(tab)) skipped += 1;
    else deletable.push(tab);
  }
  return { deletable, skipped };
}

function requestDeleteProjectSideTabFromContextMenu() {
  const tab = contextMenuProjectSideTab.value;
  hideProjectSideTabContextMenu();
  if (!tab) return;
  requestCloseProjectSideTab(tab);
}

function requestDeleteProjectSideTabsFromContextMenu(
  scope: "right" | "others" | "all",
) {
  const tab = contextMenuProjectSideTab.value;
  hideProjectSideTabContextMenu();
  if (!tab) return;
  const tabIndex = projectSideTabs.value.findIndex(
    (item) => item.id === tab.id,
  );
  const candidates =
    scope === "all"
      ? projectSideTabs.value.slice()
      : scope === "right"
        ? projectSideTabs.value.slice(tabIndex + 1)
        : projectSideTabs.value.filter((item) => item.id !== tab.id);
  const { deletable, skipped } = splitDeletableProjectSideTabs(candidates);
  if (!deletable.length) {
    toast.show(
      skipped
        ? t("agent.projectSideTabContextDeleteDisabled")
        : scope === "right"
          ? t("agent.projectSideTabContextNoRightTabs")
          : scope === "others"
            ? t("agent.projectSideTabContextNoOtherTabs")
            : t("agent.projectSideTabContextNoTabs"),
      "info",
    );
    return;
  }
  pendingDeleteProjectSideTabs.value = {
    ids: deletable.map((item) => item.id),
    skippedCount: skipped,
  };
}

function cancelDeleteProjectSideTabs() {
  pendingDeleteProjectSideTabs.value = null;
}

async function confirmDeleteProjectSideTabs() {
  const pending = pendingDeleteProjectSideTabs.value;
  pendingDeleteProjectSideTabs.value = null;
  if (!pending?.ids.length) return;
  // 逐条关闭：每条都走完整的清理流程（子会话删除、draft/PTY/webview 回收），
  // 并发的后端删除请求没有必要，串行更容易定位失败。
  for (const id of pending.ids) {
    await closeProjectSideTab(id);
  }
}

async function handleProjectSkillsSaved() {
  await loadProjects();
  await loadConfig();
}

async function handleProjectPresetTasksChanged() {
  await loadProjects();
}

async function openPresetTaskSession(sessionId: string) {
  closeProjectPresetTasks();
  await refreshSessionDetail(sessionId);
  await selectSession(sessionId);
}

const globalSearchScopeLabel = computed(() => {
  if (globalSearchTarget.value === "side") return "子会话";
  if (globalSearchTarget.value === "browser") return "浏览器";
  if (globalSearchTarget.value === "terminal") return "终端";
  return "主会话";
});

const globalSearchStatus = computed(() => {
  const query = globalSearchQuery.value.trim();
  if (!query) return "";
  if (!globalSearchResult.value.count) return "0/0";
  return `${globalSearchResult.value.index + 1}/${globalSearchResult.value.count}`;
});

function globalSearchAnchorElement() {
  if (globalSearchTarget.value === "main") return chatMainEl.value;
  if (globalSearchTarget.value === "side") return currentSideSearchAnchor();
  if (globalSearchTarget.value === "browser") {
    const tab = activeProjectSideTab.value;
    return tab?.type === "browser"
      ? (browserWebview(tab.id)?.parentElement ?? null)
      : null;
  }
  if (globalSearchTarget.value === "terminal") {
    return (
      (activeTerminalPanelRef() as unknown as { $el?: HTMLElement } | null)
        ?.$el ?? null
    );
  }
  return chatMainEl.value;
}

const globalSearchStyle = computed(() => {
  const fallback = {
    top: "9.4rem",
    right: projectSidePanelOpen.value ? "1.6rem" : "2rem",
  };
  if (!globalSearchOpen.value) return fallback;
  const rect = globalSearchAnchorElement()?.getBoundingClientRect();
  if (!rect) return fallback;
  return {
    top: `${Math.max(96, rect.top + 14)}px`,
    right: `${Math.max(18, window.innerWidth - rect.right + 18)}px`,
  };
});

function setTerminalPanelRef(key: string, el: unknown) {
  terminalPanelRefs.value[key] = el as ProjectTerminalPanelExpose | null;
}

function activeTerminalPanelRef() {
  const sessionId = currentSession.value?.id;
  const tabId = activeProjectSideTabId.value;
  if (!sessionId || !tabId) return null;
  return terminalPanelRefs.value[`${sessionId}:${tabId}`] ?? null;
}

function setPreferredGlobalSearchTarget(target: SearchTargetKind) {
  preferredGlobalSearchTarget.value = target;
}

function activateGlobalSearchTarget(target: SearchTargetKind) {
  // Do not clear terminal selections when the search popover is already closed.
  // xterm starts a drag selection on mousedown; clearing it here would run after
  // xterm's mousedown handler and cancel the selection immediately.
  if (globalSearchOpen.value) closeGlobalSearch();
  setPreferredGlobalSearchTarget(target);
}

function currentGlobalSearchTarget() {
  return preferredGlobalSearchTarget.value;
}

function searchTargetFromEvent(event?: KeyboardEvent): SearchTargetKind {
  const target = event?.target as Element | null;
  if (
    target?.closest(".parallel-demand-panel") &&
    parallelActiveTab.value === "subChat" &&
    selectedParallelSideChatTab.value
  ) {
    return "side";
  }
  if (target?.closest(".chat-main")) return "main";
  if (target?.closest(".project-side-panel")) {
    const tab = activeProjectSideTab.value;
    if (tab?.type === "side_chat") return "side";
    if (tab?.type === "browser") return "browser";
    if (tab?.type === "terminal") return "terminal";
  }
  return currentGlobalSearchTarget();
}

function clearDomSearchHighlights() {
  for (const mark of domSearchMatchElements) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    parent.normalize();
  }
  domSearchMatchElements = [];
  domSearchOriginalRoot = null;
  domSearchLastTarget = null;
}

function clearBrowserSearch(tab = activeProjectSideTab.value) {
  if (!tab || tab.type !== "browser") return;
  const webview = browserWebview(tab.id);
  if (!webview?.executeJavaScript) return;
  void webview
    .executeJavaScript(
      `
(() => {
  const marks = Array.from(document.querySelectorAll('mark[data-forge-global-search="true"]'));
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
    parent.normalize();
  }
  document.getElementById('__forge_global_search_style__')?.remove();
})()
`,
    )
    .catch(() => undefined);
}

function clearGlobalSearchArtifacts() {
  clearDomSearchHighlights();
  activeTerminalPanelRef()?.clearSearch?.();
  clearBrowserSearch();
  browserSearchLastQuery = "";
  browserSearchLastTabId = "";
  browserSearchLastIndex = -1;
}

function openGlobalSearch(target: SearchTargetKind = "main") {
  const targetChanged = globalSearchTarget.value !== target;
  if (targetChanged) {
    clearGlobalSearchArtifacts();
    globalSearchResult.value = { count: 0, index: -1 };
  }
  globalSearchTarget.value = target;
  preferredGlobalSearchTarget.value = target;
  globalSearchOpen.value = true;
  void nextTick(() => {
    globalSearchInputEl.value?.focus();
    globalSearchInputEl.value?.select();
    if (globalSearchQuery.value.trim()) void performGlobalSearch("next");
  });
}

function closeGlobalSearch() {
  globalSearchOpen.value = false;
  globalSearchQuery.value = "";
  globalSearchResult.value = { count: 0, index: -1 };
  clearGlobalSearchArtifacts();
  window.dispatchEvent(new CustomEvent("forge:search-dismiss"));
}

function shouldSkipSearchTextNode(node: Node) {
  const parent = node.parentElement;
  if (!parent) return true;
  return Boolean(
    parent.closest(
      [
        "script",
        "style",
        "textarea",
        "input",
        "select",
        "button",
        ".global-search-popover",
        ".message-hover-actions",
      ].join(","),
    ),
  );
}

function buildDomSearchMarks(root: HTMLElement, query: string) {
  clearDomSearchHighlights();
  domSearchOriginalRoot = root;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (shouldSkipSearchTextNode(node)) return NodeFilter.FILTER_REJECT;
      return (node.textContent ?? "")
        .toLowerCase()
        .includes(query.toLowerCase())
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  const lowerQuery = query.toLowerCase();
  for (const node of nodes) {
    const text = node.textContent ?? "";
    const lowerText = text.toLowerCase();
    let cursor = 0;
    let index = lowerText.indexOf(lowerQuery);
    if (index < 0) continue;
    const fragment = document.createDocumentFragment();
    while (index >= 0) {
      if (index > cursor)
        fragment.appendChild(
          document.createTextNode(text.slice(cursor, index)),
        );
      const mark = document.createElement("mark");
      mark.className = "global-search-mark";
      mark.textContent = text.slice(index, index + query.length);
      domSearchMatchElements.push(mark);
      fragment.appendChild(mark);
      cursor = index + query.length;
      index = lowerText.indexOf(lowerQuery, cursor);
    }
    if (cursor < text.length)
      fragment.appendChild(document.createTextNode(text.slice(cursor)));
    node.parentNode?.replaceChild(fragment, node);
  }
}

function domSearch(
  root: HTMLElement | null,
  query: string,
  direction: "next" | "previous",
): SearchMatchInfo {
  const normalized = query.trim();
  if (!root || !normalized) {
    clearDomSearchHighlights();
    return { count: 0, index: -1 };
  }
  const shouldRebuild =
    domSearchOriginalRoot !== root ||
    !domSearchMatchElements.length ||
    domSearchLastTarget === null ||
    (domSearchMatchElements[0]?.textContent ?? "").toLowerCase() !==
      normalized.toLowerCase();
  let currentIndex = domSearchLastTarget
    ? domSearchMatchElements.indexOf(domSearchLastTarget)
    : -1;
  if (shouldRebuild) {
    buildDomSearchMarks(root, normalized);
    currentIndex = -1;
  }
  if (!domSearchMatchElements.length) return { count: 0, index: -1 };
  const nextIndex =
    direction === "previous"
      ? currentIndex <= 0
        ? domSearchMatchElements.length - 1
        : currentIndex - 1
      : currentIndex < 0
        ? 0
        : (currentIndex + 1) % domSearchMatchElements.length;
  domSearchMatchElements.forEach((mark) => mark.classList.remove("active"));
  const target = domSearchMatchElements[nextIndex];
  target.classList.add("active");
  domSearchLastTarget = target;
  target.scrollIntoView({
    behavior: "smooth",
    block: "center",
    inline: "nearest",
  });
  return { count: domSearchMatchElements.length, index: nextIndex };
}

function currentSideSearchRoot() {
  if (
    parallelPanelOpen.value &&
    parallelActiveTab.value === "subChat" &&
    selectedParallelSideChatTab.value
  ) {
    return (
      sideMessagesSearchRootEls.value[selectedParallelSideChatTab.value.id] ??
      parallelSideChatMessagesEl.value
    );
  }
  const tab = activeProjectSideTab.value;
  if (!tab || tab.type !== "side_chat") return null;
  return (
    sideMessagesSearchRootEls.value[tab.id] ?? sideChatMessagesElement(tab.id)
  );
}

function currentSideSearchAnchor() {
  if (
    parallelPanelOpen.value &&
    parallelActiveTab.value === "subChat" &&
    selectedParallelSideChatTab.value
  ) {
    return parallelSideChatMessagesEl.value ?? parallelSideChatPanelEl.value;
  }
  const tab = activeProjectSideTab.value;
  if (!tab || tab.type !== "side_chat") return null;
  return sideChatMessagesElement(tab.id) ?? sideChatPanelElement(tab.id);
}

function browserSearchScript(
  query: string,
  direction: "next" | "previous",
  previousIndex: number,
) {
  return `
(() => {
  const query = ${JSON.stringify(query)};
  const direction = ${JSON.stringify(direction)};
  const previousIndex = ${JSON.stringify(previousIndex)};
  const styleId = '__forge_global_search_style__';
  const clearMarks = () => {
    const marks = Array.from(document.querySelectorAll('mark[data-forge-global-search="true"]'));
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      parent.normalize();
    }
  };
  clearMarks();
  if (!query.trim()) return { count: 0, index: -1 };
  if (!document.getElementById(styleId)) {
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = 'mark[data-forge-global-search="true"]{background:#ffe28a;color:inherit;border-radius:3px;padding:0 1px;}mark[data-forge-global-search="true"].active{background:#ff9f43;box-shadow:0 0 0 2px rgba(255,159,67,.35);}';
    document.documentElement.appendChild(style);
  }
  const skip = (node) => {
    const parent = node.parentElement;
    return !parent || Boolean(parent.closest('script,style,textarea,input,select,button,[contenteditable="true"]'));
  };
  const lowerQuery = query.toLowerCase();
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (skip(node)) return NodeFilter.FILTER_REJECT;
      return (node.textContent || '').toLowerCase().includes(lowerQuery) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const marks = [];
  for (const node of nodes) {
    const text = node.textContent || '';
    const lowerText = text.toLowerCase();
    let cursor = 0;
    let index = lowerText.indexOf(lowerQuery);
    if (index < 0) continue;
    const fragment = document.createDocumentFragment();
    while (index >= 0) {
      if (index > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, index)));
      const mark = document.createElement('mark');
      mark.dataset.forgeGlobalSearch = 'true';
      mark.textContent = text.slice(index, index + query.length);
      marks.push(mark);
      fragment.appendChild(mark);
      cursor = index + query.length;
      index = lowerText.indexOf(lowerQuery, cursor);
    }
    if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
    node.parentNode && node.parentNode.replaceChild(fragment, node);
  }
  if (!marks.length) return { count: 0, index: -1 };
  const nextIndex = direction === 'previous'
    ? (previousIndex <= 0 ? marks.length - 1 : previousIndex - 1)
    : (previousIndex < 0 ? 0 : (previousIndex + 1) % marks.length);
  const target = marks[nextIndex];
  target.classList.add('active');
  target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  return { count: marks.length, index: nextIndex };
})()
`;
}

async function searchBrowser(
  query: string,
  direction: "next" | "previous",
): Promise<SearchMatchInfo> {
  const tab = activeProjectSideTab.value;
  if (!tab || tab.type !== "browser") return { count: 0, index: -1 };
  const webview = browserWebview(tab.id);
  if (!webview?.executeJavaScript) return { count: 0, index: -1 };
  const normalized = query.trim();
  if (!normalized) {
    clearBrowserSearch(tab);
    return { count: 0, index: -1 };
  }
  const queryChanged =
    browserSearchLastQuery.toLowerCase() !== normalized.toLowerCase() ||
    browserSearchLastTabId !== tab.id;
  const previousIndex = queryChanged ? -1 : browserSearchLastIndex;
  const result = (await webview.executeJavaScript(
    browserSearchScript(normalized, direction, previousIndex),
  )) as SearchMatchInfo | undefined;
  browserSearchLastQuery = normalized;
  browserSearchLastTabId = tab.id;
  browserSearchLastIndex = result?.index ?? -1;
  return result ?? { count: 0, index: -1 };
}

function restoreGlobalSearchInputFocus() {
  if (!globalSearchOpen.value) return;
  window.requestAnimationFrame(() => {
    const input = globalSearchInputEl.value;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  });
}

const GLOBAL_SEARCH_WINDOW_EXPAND_LIMIT = 60;

async function performGlobalSearch(direction: "next" | "previous" = "next") {
  const query = globalSearchQuery.value.trim();
  if (!query) {
    globalSearchResult.value = { count: 0, index: -1 };
    clearGlobalSearchArtifacts();
    return;
  }

  let nextResult: SearchMatchInfo = { count: 0, index: -1 };
  if (globalSearchTarget.value === "main") {
    // 主会话窗口化渲染：当前未能命中且上方还有未挂载消息时，继续向前展开再搜，
    // 否则「搜索」会漏掉未渲染的历史消息。设置展开上限，避免超长会话把 DOM 重新撑大。
    nextResult = domSearch(
      mainMessagesSearchRootEl.value ?? messagesEl.value,
      query,
      direction,
    );
    if (nextResult.count === 0) {
      let expanded = 0;
      while (
        mainMessageWindowStart.value > 0 &&
        expanded < GLOBAL_SEARCH_WINDOW_EXPAND_LIMIT
      ) {
        const before = mainMessageWindowStart.value;
        await loadEarlierMainMessages();
        expanded += before - mainMessageWindowStart.value;
        if (mainMessageWindowStart.value === before) break;
        clearDomSearchHighlights();
        domSearchLastTarget = null;
        nextResult = domSearch(
          mainMessagesSearchRootEl.value ?? messagesEl.value,
          query,
          direction,
        );
        if (nextResult.count > 0) break;
      }
    }
  } else if (globalSearchTarget.value === "side") {
    nextResult = domSearch(currentSideSearchRoot(), query, direction);
  } else if (globalSearchTarget.value === "browser") {
    nextResult = await searchBrowser(query, direction);
  } else if (globalSearchTarget.value === "terminal") {
    nextResult = activeTerminalPanelRef()?.search?.(query, direction) ?? {
      count: 0,
      index: -1,
    };
  }

  globalSearchResult.value = nextResult;
  // restoreGlobalSearchInputFocus();
}

function handleGlobalSearchInput() {
  domSearchLastTarget = null;
  browserSearchLastIndex = -1;
  void nextTick(() => performGlobalSearch("next"));
}

function handleGlobalSearchKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    closeGlobalSearch();
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    void performGlobalSearch(event.shiftKey ? "previous" : "next");
  }
}

function focusActiveDiffSearchInput() {
  const input = document.querySelector(
    ".diff-maximize-overlay .diff-view-search-input, .code-review-file-diff-dialog .diff-view-search-input",
  ) as HTMLInputElement | null;
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}

function handleGlobalSearchShortcut(event: KeyboardEvent) {
  const isFindShortcut =
    event.key.toLowerCase() === "f" && (event.metaKey || event.ctrlKey);
  if (!isFindShortcut) return;
  event.preventDefault();
  event.stopPropagation();

  if (focusActiveDiffSearchInput()) {
    closeGlobalSearch();
    return;
  }

  clearGlobalSearchArtifacts();
  globalSearchResult.value = { count: 0, index: -1 };
  openGlobalSearch(searchTargetFromEvent(event));
}

function handleBrowserBeforeInput(
  tab: ProjectSideTab,
  event: Event,
  inputArg?: { key?: string; meta?: boolean; control?: boolean },
) {
  const eventWithInput = event as Event & {
    input?: { key?: string; meta?: boolean; control?: boolean };
    key?: string;
    meta?: boolean;
    control?: boolean;
  };
  const input = inputArg ?? eventWithInput.input ?? eventWithInput;
  const key = input.key?.toLowerCase() ?? "";
  if (key !== "f" || (!input.meta && !input.control)) return;
  event.preventDefault();
  event.stopPropagation();
  activateProjectSideTab(tab);
  openGlobalSearch("browser");
}

function handleDocumentClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    imageContextMenu.value.visible &&
    target instanceof Element &&
    !target.closest(".image-context-menu")
  ) {
    hideImageContextMenu();
  }

  if (
    browserContextMenu.value.visible &&
    target instanceof Element &&
    !target.closest(".browser-context-menu")
  ) {
    hideBrowserContextMenu();
  }

  if (chatTextSelection.value.visible && target instanceof Element) {
    const selectedText = window.getSelection()?.toString().trim() ?? "";
    const keepMessageSelection = Boolean(
      selectedText && target.closest(".messages"),
    );
    if (!target.closest(".chat-selection-popover") && !keepMessageSelection) {
      clearChatTextSelection();
    }
  }

  if (
    projectSideTabContextMenu.value.visible &&
    target instanceof Element &&
    !target.closest(".project-side-tab-context-menu")
  ) {
    hideProjectSideTabContextMenu();
  }

  if (
    showProjectSideTabMenu.value &&
    target instanceof Element &&
    !target.closest(".project-side-add-wrap")
  ) {
    showProjectSideTabMenu.value = false;
  }

  if (
    browserAspectMenuOpenTabId.value &&
    target instanceof Element &&
    !target.closest(".browser-aspect-wrap")
  ) {
    browserAspectMenuOpenTabId.value = "";
  }

  if (
    browserMoreMenuOpenTabId.value &&
    target instanceof Element &&
    !target.closest(".browser-more-wrap")
  ) {
    browserMoreMenuOpenTabId.value = "";
  }

  const composer = composerRef.value;
  if (!composer?.showModelMenu) return;
  const menuRef = composer.modelMenuRef;
  if (menuRef && target && !menuRef.contains(target)) {
    composer.closeModelMenu();
  }
}

function handleDocumentMouseDown(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    chatTextSelection.value.visible &&
    target instanceof Element &&
    !target.closest(".chat-selection-popover")
  ) {
    clearChatTextSelection();
  }
}

function handleDocumentKeydown(event: KeyboardEvent) {
  handleGlobalSearchShortcut(event);
  if (event.defaultPrevented) return;
  if (event.key === "Escape") {
    if (globalSearchOpen.value) {
      closeGlobalSearch();
      return;
    }
    if (projectSideTabContextMenu.value.visible) {
      hideProjectSideTabContextMenu();
      return;
    }
    hideBrowserContextMenu();
  }
}

function handleDiffMaximizeOpen() {
  if (globalSearchOpen.value) closeGlobalSearch();
}

function handleWindowResize() {
  windowWidth.value = window.innerWidth;
  syncProjectSidePanelWidth();
  // 右键菜单用 fixed 坐标定位，窗口尺寸变化后原落点可能越界。
  hideProjectSideTabContextMenu();
}

// 项目/会话列表变化时，回收已被删除或已移出项目的会话的常驻 CLI 面板。
watch(
  [sessions, projects],
  () => {
    if (!mountedMainCliSessionIds.value.length) return;
    for (const sessionId of mountedMainCliSessionIds.value.slice()) {
      const cachedSession = sessionCache.get(sessionId) ?? null;
      const meta =
        sessions.value.find((session) => session.id === sessionId) ?? null;
      // 会话已删除（本地已无任何元数据）：卸载其终端面板。
      if (!meta && !cachedSession) {
        releaseMainCliPanel(sessionId);
        continue;
      }
      // 项目已被移除：常驻面板已无对应的项目根路径，同步回收。
      const rootPath = mainCliSessionRootPaths.value[sessionId] ?? "";
      if (
        projects.value.length &&
        !projects.value.some((project) => project.rootPath === rootPath)
      ) {
        releaseMainCliPanel(sessionId);
      }
    }
  },
  { deep: false },
);

// 运行模式切到 CLI 时，确保当前会话的常驻终端面板存在（默认模式无终端面板）。
watch(
  [
    isCliAgentMode,
    () => currentSession.value?.id,
    () => contextProject.value?.rootPath ?? "",
  ],
  ([cliMode, sessionId, rootPath]) => {
    if (!cliMode || !sessionId || !rootPath) return;
    // 补写之前因 rootPath 未就绪而登记待挂载的会话（例如刚新建、项目列表尚未刷新的会话）。
    const pendingSessionIds = Object.keys(pendingMainCliRootPaths.value);
    if (pendingSessionIds.length) {
      pendingMainCliRootPaths.value = {};
      for (const pendingSessionId of pendingSessionIds) {
        if (pendingSessionId === sessionId) continue;
        const meta = sessions.value.find(
          (session) => session.id === pendingSessionId,
        );
        const pendingRootPath = meta
          ? (projects.value.find((project) => project.id === meta.projectId)
              ?.rootPath ?? "")
          : "";
        if (pendingRootPath)
          ensureMainCliPanelMounted(pendingSessionId, pendingRootPath);
      }
    }
    ensureMainCliPanelMounted(sessionId, rootPath);
  },
  { immediate: true },
);

watch(isCurrentSessionPending, (isPending) => {
  if (isPending) {
    scrollToBottom({ force: true });
  } else {
    scrollToBottom();
  }
});

/**
 * 切换会话后，关掉「刚切过去那个会话」的右上角执行完成提示。
 *
 * 放在这里而不是 selectSession 里：用户切到某会话的路径有很多
 * （左侧点击、点击提示、新建会话、删除后自动选中下一条…），
 * 统一以 currentSession 的最终值为准，才能不漏也不误关——只关被选中的那一条，
 * 其它仍在跑的会话完成后留下的提示保持不动。
 */
watch(
  () => currentSession.value?.id,
  (sessionId) => {
    if (sessionId) dismissSessionCompletedToast(sessionId);
  },
);

watch(
  isCurrentConversationBusy,
  (busy) => {
    emit("agent-busy-changed", busy);
    if (busy) showProjectSideTabMenu.value = false;
  },
  { immediate: true },
);

watch(
  isParallelRequirementQueueRunning,
  (running) => {
    emit("parallel-requirement-queue-running-changed", running);
  },
  { immediate: true },
);

watch(
  parallelPanelOpen,
  (open) => {
    emit("parallel-panel-open-changed", open);
  },
  { immediate: true },
);

watch(
  () => currentSession.value?.id,
  () => {
    editingMainMessageId.value = null;
    editingMainAttachmentIds.value = [];
  },
);

watch(
  // 流式期间 displayBlocks / liveContent 每次分片都会更新：
  //   - displayBlocks 是 computed，内容变化时会返回新的数组引用；
  //   - liveContent 是字符串 ref，直接按值比较；
  //   - processBlocksRevision 覆盖「块被就地修改」的场景（displayBlocks 不会因此失效）。
  // 因此不依赖 deep 就能触发；去掉 deep 可避免每次分片都对整棵过程块做一次
  // 递归遍历（流式推理分片可达数万次，累积开销可观）。
  [displayBlocks, liveContent, processBlocksRevision],
  () => {
    if (isCurrentSessionPending.value) {
      scrollToBottom();
    }
  },
);

watch(
  () => pendingAttachments.value.length,
  () => {
    composerHeight.value = clampComposerHeight(composerHeight.value);
    void nextTick(() => composerRef.value?.syncComposerHeight());
  },
);

watch(
  [input, pendingAttachments, composerHeight],
  () => cacheCurrentMainComposerDraft(),
  { deep: true },
);

watch(
  () => [projectSideTabs.value, activeProjectSideTabId.value],
  () => cacheCurrentProjectSideTabsState(),
  { deep: true },
);

watch(
  () => contextProject.value?.id,
  (projectId, previousProjectId) => {
    if (previousProjectId && projectId !== previousProjectId) {
      clearCodeReviewForProjectSwitch();
    }
    gitCommitBranches.value = [];
    gitCommitLocalBranches.value = [];
    gitCommitCurrentBranch.value = "";
    void checkCurrentProjectGitRepository(projectId ?? "");
    if (projectId) void handleLoadGitBranches();
    void loadSlashSkillMcpData();
    parallelRequirementGroups.value = [];
    parallelItemDrafts.value = {};
    selectedParallelRequirementId.value = "";
    parallelRequirementContentDraft.value = "";
    parallelGroupDraft.value = "";
    parallelGroupModalOpen.value = false;
    parallelGroupModalName.value = "";
    parallelGroupModalBaselineBranch.value = "";
    parallelLocalGitBranches.value = [];
    parallelGroupModalError.value = "";
    parallelRequirementModalEditingId.value = "";
    closeParallelRequirementModal();
    parallelRequirementSearch.value = "";
    cancelEditParallelRequirement();
    parallelRequirementsError.value = "";
    if (parallelPanelOpen.value && projectId)
      void loadParallelRequirements(projectId);
  },
);

watch(parallelPanelOpen, (open) => {
  if (open) void loadParallelRequirements();
});

watch(parallelActiveTab, (tab) => {
  if (tab === "requirements" && parallelPanelOpen.value)
    void loadParallelRequirements();
  if (tab === "subChat") scrollParallelSideChatToBottomAfterRender();
});

watch(selectedParallelChildSessionId, () => {
  syncSelectedParallelChildSessionDraft();
  if (parallelActiveTab.value === "subChat")
    scrollParallelSideChatToBottomAfterRender();
});

watch(
  () => {
    const tab = activeProjectSideTab.value;
    if (!tab || tab.type !== "side_chat") return 0;
    return sideChatDraft(tab.id).pendingAttachments.length;
  },
  () => {
    const tab = activeProjectSideTab.value;
    if (!tab || tab.type !== "side_chat") return;
    const draft = sideChatDraft(tab.id);
    draft.composerHeight = clampSideChatComposerHeight(
      tab.id,
      draft.composerHeight,
    );
  },
);

onMounted(async () => {
  sidebarWidth.value = clampSidebarWidth(
    loadStoredNumber(SIDEBAR_WIDTH_STORAGE_KEY, SIDEBAR_WIDTH_DEFAULT),
  );
  const storedComposerHeight = clampComposerHeight(
    loadStoredNumber(COMPOSER_HEIGHT_STORAGE_KEY, COMPOSER_HEIGHT_DEFAULT),
  );
  composerHeight.value = storedComposerHeight;
  mainComposerDefaultHeight.value = storedComposerHeight;
  projectSidePanelWidth.value = clampProjectSidePanelWidth(
    loadStoredNumber(
      PROJECT_SIDE_PANEL_WIDTH_STORAGE_KEY,
      PROJECT_SIDE_PANEL_WIDTH_DEFAULT,
    ),
  );
  document.addEventListener("mousedown", handleDocumentMouseDown);
  document.addEventListener("click", handleDocumentClick);
  document.addEventListener("keydown", handleDocumentKeydown);
  document.addEventListener("contextmenu", handleImageContextMenu);
  window.addEventListener("resize", handleWindowResize);
  window.addEventListener("forge:diff-maximize-open", handleDiffMaximizeOpen);
  if (isElectronRuntime) {
    unsubscribeRuntime = bridge.agent.onRuntimeEvent((event) => {
      mainSessionStream(event.threadId).applyEvent(event, event.threadId);
      if (event.kind === "turn_started") {
        resetWebviewControlIndicator();
        resetTerminalControlIndicator();
      }
      if (event.kind === "user_input_requested" && event.threadId) {
        /*
         * ask-me 卡片弹出 = 任务**没有**跑完，模型停在这里等用户决策。
         *
         * 与「回复完成」走同一条链路（系统通知 + 右上角常驻提示），只是文案不同：
         * 用户在别的会话 / 别的应用里时，必须能判断出「它卡住了、在等我」，
         * 而不是「它已经答完了」。
         *
         * 系统通知由 App 统一发送（权限与窗口聚焦判断都在主进程做）；
         * 右上角提示按会话去重，因此子会话的提问会归到它的父会话上。
         */
        emit("agent-ask-pending", event.threadId);
        const noticeSessionId = noticeSessionIdForThread(event.threadId);
        if (noticeSessionId) notifySessionAwaitingInput(noticeSessionId);
      }
      if (event.kind === "user_input_resolved") {
        /*
         * 这次提问已经有结果了（用户作答 / 超时 / 中止）：
         *「等待你确认」这条提示的目的已经达成或已失效。
         * 作答成功时这一轮稍后会跑完并换成「执行完成」（同一个 toast key），
         * 超时则直接结束本回合 —— 两种情况下旧提示先收掉都不会丢信息，
         * 留在别的会话里那句「它在等你确认」反而是误导。
         */
        const noticeSessionId = noticeSessionIdForThread(event.threadId ?? "");
        if (noticeSessionId) dismissSessionCompletedToast(noticeSessionId);
      }
      if (event.kind === "turn_aborted" || event.kind === "turn_failed") {
        // 本轮被中止 / 失败：它不再「等用户确认」，那条提示会变成误导。
        const noticeSessionId = noticeSessionIdForThread(event.threadId ?? "");
        if (noticeSessionId) dismissSessionCompletedToast(noticeSessionId);
      }
      if (event.kind === "tool_call_started") {
        const detail = event.detail ?? {};
        const toolName =
          typeof detail.toolName === "string" ? detail.toolName : "";
        if (isWebviewControlToolName(toolName)) {
          const tabId = extractWebviewControlTabId(
            typeof detail.toolInput === "string" ? detail.toolInput : "",
          );
          const activeBrowserTabId =
            tabId || activeBrowserControlTab()?.id || "";
          setActiveWebviewControlIndicator(activeBrowserTabId, event.itemId);
        }
        if (isTerminalControlToolName(toolName)) {
          const tabId = extractTerminalControlTabId(
            typeof detail.toolInput === "string" ? detail.toolInput : "",
          );
          const activeTerminalTabId =
            tabId || activeTerminalControlTab()?.id || "";
          setActiveTerminalControlIndicator(activeTerminalTabId, event.itemId);
        }
      }
      if (
        event.kind === "turn_completed" ||
        event.kind === "turn_failed" ||
        event.kind === "turn_aborted"
      ) {
        resetWebviewControlIndicator();
        resetTerminalControlIndicator();
      }
      if (
        event.threadId === currentSession.value?.id &&
        (event.kind === "tool_call_finished" || event.kind === "turn_completed")
      ) {
        void refreshTurnFileChanges();
      }
      if (
        event.kind === "tool_call_finished" &&
        event.detail?.toolName === "update_project_memory"
      ) {
        void loadProjects();
      }
      if (event.kind === "usage") {
        if (event.threadId === currentSession.value?.id) {
          currentRoundTokenUsage.value = {
            inputTokens:
              typeof event.detail?.inputTokens === "number"
                ? event.detail.inputTokens
                : 0,
            outputTokens:
              typeof event.detail?.outputTokens === "number"
                ? event.detail.outputTokens
                : 0,
          };
        }
        for (const [tabId, draft] of Object.entries(sideChatDrafts.value)) {
          if (event.threadId === draft.session?.id) {
            draft.currentRoundTokenUsage = {
              inputTokens:
                typeof event.detail?.inputTokens === "number"
                  ? event.detail.inputTokens
                  : 0,
              outputTokens:
                typeof event.detail?.outputTokens === "number"
                  ? event.detail.outputTokens
                  : 0,
            };
          }
        }
      }
      for (const [tabId, draft] of Object.entries(sideChatDrafts.value)) {
        const sessionId = draft.session?.id ?? null;
        sideChatStream(tabId).applyEvent(event, sessionId);
        if (event.threadId === sessionId) {
          if (tabId.startsWith("parallel-requirement-")) {
            if (
              parallelActiveTab.value === "subChat" &&
              sessionId === selectedParallelChildSessionId.value
            ) {
              scrollParallelSideChatToBottom();
            }
          } else {
            scrollActiveSideChatToBottom(tabId);
          }
        }
        if (event.threadId === sessionId && event.kind === "turn_completed") {
          const messages = draft.session?.messages ?? [];
          const hasAssistant = messages.some(
            (message) => message.role === "assistant",
          );
          if (!hasAssistant && sideChatLiveContent(tabId).trim()) {
            draft.session = {
              ...(draft.session as AgentChildSession),
              messages: [
                ...messages,
                {
                  id: `live-${event.threadId}`,
                  role: "assistant",
                  content: sideChatLiveContent(tabId),
                  createdAt: new Date().toISOString(),
                },
              ],
            };
          }
        }
        if (
          event.threadId === sessionId &&
          (event.kind === "tool_call_finished" ||
            event.kind === "turn_completed")
        ) {
          void refreshSideChatTurnFileChanges(tabId);
        }
      }
    });
    unsubscribeApproval = bridge.agent.onApprovalRequested((approval) => {
      // 并发场景下多个会话可能同时请求审批，统一入队后按顺序展示。
      if (pendingApprovalQueue.value.some((item) => item.id === approval.id))
        return;
      pendingApprovalQueue.value = [...pendingApprovalQueue.value, approval];
    });
    unsubscribeScheduledTaskRefresh =
      bridge.scheduledTasks.onAgentPromptCompleted((payload) => {
        // 定时任务在后台跑完一轮提示词：
        // - 「新建会话」模式会在目标项目里凭空多出一条会话；
        // - 「追加到现有会话」模式会改动目标会话的 updatedAt（进而影响列表排序与标题）。
        // 两种情况都必须强制重拉该项目的会话列表：loadSessionsForProject 在项目已加载过时
        // 会被 loadedSessionProjectIds 缓存短路直接返回，新会话/新标题就永远显示不出来。
        const refresh = loadSessionsForProject(payload.projectId, {
          force: true,
        });
        // 「新建会话」模式：会话是后台凭空产生的，用户看不到任何「新建」动作。
        // 列表刷新后把目标项目展开，让这条新会话直接出现在左侧树里。
        if (payload.sessionMode !== "existing") {
          void refresh.then(() => {
            projectSidebarRef.value?.revealProjectSessions(payload.projectId);
          });
        }
        // 「追加到现有会话」时后台改写了目标会话的消息：
        // - 目标会话正被打开着：必须同步 currentSession，否则界面上看不到新消息；
        // - 目标会话没被选中：它可能还留在 sessionCache 里（selectSession 优先读缓存），
        //   不刷新的话切回去看到的仍是追加前的旧快照，只能靠整页刷新才更新。
        // 所以两种情况都统一重拉一次会话详情（refreshSessionDetail 会同时更新缓存与列表元数据）。
        void refreshSessionDetail(payload.sessionId).catch(() => {
          // 会话可能已被删除，或与列表刷新存在竞争；忽略即可，用户下次选中时会重新拉取。
        });
      });
    unsubscribeBrowserOpenNewTab = bridge.app.onBrowserOpenNewTab((payload) => {
      handleBrowserOpenNewTab(payload);
    });
    unsubscribeWebviewControlRequest = bridgeClient.on(
      "agent:webview-control-request",
      (payload) => {
        void handleWebviewControlRequest(payload);
      },
    );
    unsubscribeTerminalControlRequest = bridgeClient.on(
      "agent:terminal-control-request",
      (payload) => {
        void handleTerminalControlRequest(payload);
      },
    );
    unsubscribeSidebarControlRequest = bridgeClient.on(
      "agent:sidebar-control-request",
      (payload) => {
        void handleSidebarControlRequest(payload);
      },
    );
  }
  // 监听"内置侧边栏代码编辑器"打开请求（可能来自 Git-tree / DiffView / 聊天选区菜单）。
  window.addEventListener(
    OPEN_BUILTIN_CODE_EDITOR_EVENT,
    onBuiltinCodeEditorWindowOpen,
  );
  // 监听「从其它模块跳过来打开某条会话」（需求管理里点绑定会话）。
  window.addEventListener(OPEN_AGENT_SESSION_EVENT, handleOpenAgentSessionEvent);
  // 若在 AgentPanel 挂载前已有 pending 目标（例如来自其它窗口/延迟请求），挂载后补一次消费。
  const initialPending = takePendingBuiltinCodeEditorTarget();
  if (initialPending) handleBuiltinCodeEditorOpenEvent(initialPending);
  agentInitialLoading.value = true;
  let initialSessionId = "";
  try {
    await loadConfig();
    await loadProjects();
    // 挂载前就已到达的「打开指定会话」请求：优先于默认选中第一条会话。
    const pendingSessionTarget = takePendingAgentSessionTarget();
    if (pendingSessionTarget) {
      await openSessionFromRequirement(pendingSessionTarget);
      return;
    }
    await loadInitialSessions();
    const activeSessions = sessionsForProject(activeProjectId.value);
    initialSessionId = activeSessions[0]?.id ?? sessions.value[0]?.id ?? "";
    if (initialSessionId) await selectSession(initialSessionId);
  } finally {
    agentInitialLoading.value = false;
  }
  if (initialSessionId) {
    // 首次进入默认选中某个会话时，左侧列表也要跟着定位到该行：
    // 项目可能排在列表很下面（会话多了还会滚出视野），只高亮不滚动的话
    // 用户看不到「当前选中的是哪一个」。
    // 放在 initialLoading 收起之后：骨架消失会改变列表高度，先滚会被顶走；
    // 用 "auto" 直接定位，避免开屏先播一段平滑滚动动画。
    await nextTick();
    projectSidebarRef.value?.revealSession(initialSessionId, "auto");
  }
});

onUnmounted(() => {
  panelDisposed = true;
  // 模块被切走（顶部 tab 切到工作流等）：会话完成提示的点击动作绑定在本组件上，
  // 留着会变成点了没反应（或对着已销毁状态切会话），一并收掉。
  toast.dismissByKeyPrefix(SESSION_COMPLETED_TOAST_KEY_PREFIX);
  document.removeEventListener("mousedown", handleDocumentMouseDown);
  document.removeEventListener("click", handleDocumentClick);
  document.removeEventListener("keydown", handleDocumentKeydown);
  document.removeEventListener("contextmenu", handleImageContextMenu);
  window.removeEventListener("resize", handleWindowResize);
  window.removeEventListener(
    "forge:diff-maximize-open",
    handleDiffMaximizeOpen,
  );
  if (mainErrorAutoCloseTimer) {
    window.clearTimeout(mainErrorAutoCloseTimer);
    mainErrorAutoCloseTimer = null;
  }
  window.clearTimeout(earlierLoadingHintTimer);
  if (archivedSessionSearchTimer) {
    window.clearTimeout(archivedSessionSearchTimer);
    archivedSessionSearchTimer = null;
  }
  for (const { timer } of sideErrorAutoCloseTimers.values()) {
    window.clearTimeout(timer);
  }
  sideErrorAutoCloseTimers.clear();
  unsubscribeRuntime?.();
  unsubscribeApproval?.();
  unsubscribeScheduledTaskRefresh?.();
  unsubscribeBrowserOpenNewTab?.();
  unsubscribeWebviewControlRequest?.();
  unsubscribeTerminalControlRequest?.();
  unsubscribeSidebarControlRequest?.();
  window.removeEventListener(
    OPEN_BUILTIN_CODE_EDITOR_EVENT,
    onBuiltinCodeEditorWindowOpen,
  );
  window.removeEventListener(OPEN_AGENT_SESSION_EVENT, handleOpenAgentSessionEvent);
  if (isElectronRuntime && pendingApprovalQueue.value.length) {
    // 卸载时把所有排队中的审批请求一并置为拒绝，避免主进程侧悬挂等待超时。
    for (const approval of pendingApprovalQueue.value) {
      bridge.agent.resolveApproval(approval.id, false);
    }
    pendingApprovalQueue.value = [];
  }
  stopSidebarResize?.();
  stopComposerResize?.();
  stopProjectSidePanelResize?.();
  revokeAttachmentPreviews(pendingAttachments.value);
  for (const draft of Object.values(mainComposerDrafts.value)) {
    revokeAttachmentPreviews(draft.pendingAttachments);
  }
});
</script>

<template>
  <div ref="layoutEl" class="agent-layout">
    <div
      class="agent-sidebar-wrap"
      :class="{ 'parallel-panel-left-locked': parallelPanelOpen }"
      :style="{ width: `${sidebarWidth}px` }"
      @click="handleParallelLeftLockClick"
    >
      <ProjectSidebar
        ref="projectSidebarRef"
        :projects="projects"
        :groups="projectGroups"
        :sessions="sessions"
        :active-project-id="activeProjectId"
        :current-session-id="currentSession?.id ?? null"
        :pending-session-ids="sidebarPendingSessionIds"
        :can-add-project="hasConfiguredModel"
        :can-delete-project="canDeleteProject"
        :current-conversation-busy="isCurrentConversationBusy"
        :busy-project-ids="busyProjectIds"
        :initial-loading="agentInitialLoading"
        :loading-project-ids="sessionLoadingProjectIds"
        @select-session="requestSessionSwitch"
        @new-chat="requestNewChat"
        @open-settings-section="requestOpenSettingsSection"
        @open-plugin-market="openPluginMarket"
        @add-project="openAddProject"
        @create-worktree-project="openWorktreeDialog"
        @open-settings="openSettings"
        @open-project-settings="openProjectSettings"
        @open-preset-tasks="openProjectPresetTasks"
        @request-delete-project="requestDeleteProject"
        @request-delete-session="requestDeleteSession"
        @archive-session="archiveMainSession"
        @open-archived-sessions="requestOpenArchivedSessions"
        @projects-changed="handleProjectsChanged"
        @groups-changed="handleProjectGroupsChanged"
        @sessions-changed="handleSessionsChanged"
        @session-moved="requestSessionMoved"
        @project-expanded="loadSessionsForProject"
      />
    </div>

    <div
      class="agent-sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      :aria-valuenow="sidebarWidth"
      @mousedown="startSidebarResize"
    />

    <section class="chat-panel">
      <ChatContextBar
        ref="chatContextBarRef"
        v-if="hasConfiguredModel && contextProject && currentSession"
        :project-name="contextProject.name"
        :session-title="contextSessionTitle"
        :project-description="contextProject.description ?? ''"
        :session-description="contextSessionDescription"
        :root-path="contextProject.rootPath"
        :side-panel-open="projectSidePanelOpen"
        :preset-tasks="contextProject.presetTasks ?? []"
        :interaction-disabled="
          isCurrentConversationBusy || parallelPanelOpening
        "
        :show-parallel-panel="currentProjectGitRepository === true"
        :parallel-panel-open="parallelPanelOpen"
        :parallel-panel-loading="parallelPanelOpening"
        @open-preset-tasks="openProjectPresetTasks(contextProject.id)"
        @run-preset-task="runProjectPresetTask(contextProject.id, $event)"
        @edit-preset-task="editProjectPresetTask(contextProject.id, $event)"
        @toggle-side-panel="toggleProjectSidePanel"
        @toggle-parallel-panel="toggleParallelPanel"
        @open-code-editor="openProjectCodeEditor"
        @open-git-control="openGitControl"
      />
      <!-- 占位元素 -->
      <div v-else class="cover-chatContextBar"></div>

      <AgentModelInit
        v-if="!hasConfiguredModel && !agentInitialLoading"
        @imported="handleInitImported"
        @open-settings="openSettings"
      />
      <div
        v-if="hasConfiguredModel"
        class="chat-content-shell"
        :class="{ 'side-open': projectSidePanelOpen && contextProject }"
      >
        <div
          ref="chatMainEl"
          class="chat-main"
          :class="{ 'parallel-panel-left-locked': parallelPanelOpen }"
          @pointerdown="activateGlobalSearchTarget('main')"
          @mousedown="activateGlobalSearchTarget('main')"
          @focusin="setPreferredGlobalSearchTarget('main')"
          @click="handleParallelLeftLockClick"
        >
          <!--
            主会话 CLI 终端：参考右侧终端标签页（ProjectTerminalPanel）的缓存方案。
            与右侧终端一致：按「会话」常驻挂载，切换会话只切换可见性（v-show），
            xterm 实例与 PTY 全程保活，不做销毁重建、也不做画面还原，
            因此不会出现切回时的错行/残影。
            不可见的面板不会主动创建 CLI 进程（见 CliAgentPanel 的 deferredStart），
            并设有与右侧终端一致的数量上限（超出后回收最久未使用的终端进程）。
            默认模式（8-forge-ai）下 isCliAgentMode 为 false，此处整体不渲染，原逻辑不受影响。
          -->
          <CliAgentPanel
            v-for="panel in cachedMainCliPanels"
            v-show="isMainCliPanelActive(panel)"
            :key="panel.sessionId"
            :ref="(el) => setMainCliPanelRef(panel.sessionId, el)"
            :root-path="panel.rootPath"
            :mode="coreAgent"
            :cache-key="panel.sessionId"
            :project-id="panel.projectId"
            :active="isMainCliPanelActive(panel)"
            @history="openCliHistoryViewer"
          />
          <div
            v-if="isCliAgentMode && contextProject"
            class="composer-resizer"
            role="separator"
            aria-orientation="horizontal"
            :aria-valuenow="composerHeight"
            @mousedown="startComposerResize"
          />
          <div
            v-if="isCliAgentMode && contextProject"
            class="composer-wrap"
            :style="{ height: `${composerHeight}px` }"
          >
            <ChatComposer
              ref="composerRef"
              v-model="effectiveComposerInput"
              :cli-mode="true"
              :pending-attachments="cliPendingAttachments"
              :config="config"
              :active-model="activeModel"
              :token-usage="currentTokenUsageTotal"
              :current-round-token-usage="currentRoundTokenUsage"
              :context-token-usage="currentTokenUsage"
              :context-content-length="currentContentLength"
              :is-pending="isCurrentSessionPending"
              :can-send="cliCanSend"
              :enable-slash-commands="true"
              :git-branches="gitCommitBranches"
              :local-git-branches="gitCommitLocalBranches"
              :current-git-branch="gitCommitCurrentBranch"
              :project-root-path="contextProject?.rootPath ?? ''"
              :project-id="contextProject?.id ?? ''"
              :project-name="contextProject?.name ?? ''"
              :common-prompts="contextProject?.commonPrompts ?? []"
              :show-git-branch-operations="currentProjectGitRepository === true"
              :git-branch-action-loading="gitBranchActionLoading"
              :slash-skills="slashSkills"
              :slash-mcp-servers="slashMcpServers"
              :slash-workspace-root="slashWorkspaceRoot"
              :attachment-preview-src="attachmentPreviewSrc"
              @height-change="handleComposerHeightChange"
              @trust-depth-change="handleTrustDepthChange"
              @reasoning-effort-change="handleReasoningEffortChange"
              @send="handleCliSend"
              @switch-model="handleSwitchModel"
              @slash-file-picked="addCliSlashFile"
              @git-commit-command="handleGitCommitCommand"
              @generate-git-commit-message="handleGenerateGitCommitMessage"
              @load-git-branches="handleLoadGitBranches"
              @switch-git-branch="handleSwitchComposerGitBranch"
              @create-git-branch="handleCreateComposerGitBranch"
              @common-prompts-changed="applyUpdatedProject"
              @open-code-review="openCodeReviewModal"
              @files-selected="handleCliFilesSelected"
              @remove-attachment="removeCliAttachment"
              @open-image="openPendingImage"
              @open-file="openFileAttachment"
              @open-code-review-result="openCodeReviewResultPreview"
              @paste="handleCliPaste"
              @keydown="handleCliKeydown"
              @compositionstart="handleCompositionStart"
              @compositionend="handleCompositionEnd"
            />
          </div>
          <template v-else>
            <div class="chat-messages-wrap">
              <div
                ref="messagesEl"
                class="messages-container"
                @scroll="handleMessagesScroll"
              >
                <div
                  ref="mainChatPosterSourceEl"
                  class="main-chat-poster-source"
                >
                  <div ref="mainMessagesSearchRootEl" class="chat-search-root">
                    <ChatMessageList
                      class="main-chat-message-list"
                      :messages="visibleMainMessages"
                      :loading-earlier="showEarlierLoadingHint"
                      :is-pending="isCurrentSessionPending"
                      :empty-text="t('agent.emptyChat')"
                      :pending-process-blocks="displayBlocks"
                      :pending-live-content="liveContent"
                      :pending-model-round="pendingModelRound"
                      :pending-model-round-max="pendingModelRoundMax"
                      :pending-started-at="currentTurnStartedAt"
                      :pending-supplemented="currentTurnSupplemented"
                      :pending-finishing="currentTurnFinishing"
                      :request-turn-supplement="requestMainTurnSupplement"
                      :request-turn-finish="requestMainTurnFinish"
                      :pending-file-changes="pendingFileChanges"
                      :project-root="contextProject?.rootPath ?? ''"
                      :project-id="contextProject?.id ?? ''"
                      :anchor-user-messages="true"
                      :editable-message-id="editableMainMessageId"
                      :show-delete-message="
                        Boolean(currentSession) && !isCurrentSessionPending
                      "
                      :is-work-process-open="isWorkProcessOpen"
                      :message-copy-text="messageCopyText"
                      @update-work-process-open="setWorkProcessOpen"
                      @copy-message="copyMessage"
                      @edit-message="handleEditMainMessage"
                      @delete-message="requestDeleteCurrentSessionMessage"
                      @open-search-settings="openSearchSettings"
                      @open-file="openFileAttachment"
                      @open-code-review="openCodeReviewResultPreview"
                      @text-selection="
                        (payload) => handleChatTextSelection('main', payload)
                      "
                      @clear-text-selection="clearChatTextSelection"
                      @continue-ask="
                        (text) =>
                          sendCurrentSessionMessage(text, [], undefined, true)
                      "
                      @select-follow-up="sendCurrentSessionMessage($event)"
                    />
                  </div>
                </div>
                <Transition name="main-session-loading-fade">
                  <div
                    v-if="agentInitialLoading || mainSessionDetailLoading"
                    class="main-session-loading-overlay"
                    aria-live="polite"
                    aria-busy="true"
                  >
                    <section
                      class="main-session-loading-card"
                      aria-label="加载会话中"
                    >
                      <div class="main-session-loading-mark" aria-hidden="true">
                        <span class="main-session-loading-mark-dot"></span>
                      </div>
                      <div class="main-session-loading-copy">
                        <p>正在整理会话</p>
                        <h3>加载会话中...</h3>
                      </div>
                      <div
                        class="main-session-loading-skeleton"
                        aria-hidden="true"
                      >
                        <span class="line title"></span>
                        <span class="line short"></span>
                        <span class="line long"></span>
                        <span class="line medium"></span>
                      </div>
                    </section>
                  </div>
                </Transition>
                <div class="messages-tool-dock" @click.stop>
                  <button
                    type="button"
                    class="messages-tool-trigger"
                    title="小工具"
                    aria-label="小工具"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M6.2 1.8a1 1 0 0 1 1.6 0l.58.8c.14.2.4.3.64.23l.94-.28a1 1 0 0 1 1.22 1.22l-.28.94c-.07.24.03.5.23.64l.8.58a1 1 0 0 1 0 1.6l-.8.58c-.2.14-.3.4-.23.64l.28.94a1 1 0 0 1-1.22 1.22l-.94-.28a.62.62 0 0 0-.64.23l-.58.8a1 1 0 0 1-1.6 0l-.58-.8a.62.62 0 0 0-.64-.23l-.94.28A1 1 0 0 1 2.82 9.7l.28-.94a.62.62 0 0 0-.23-.64l-.8-.58a1 1 0 0 1 0-1.6l.8-.58c.2-.14.3-.4.23-.64l-.28-.94a1 1 0 0 1 1.22-1.22l.94.28c.24.07.5-.03.64-.23l.58-.8ZM7 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"
                      />
                    </svg>
                  </button>
                  <div class="messages-tool-menu">
                    <button type="button" @click="shareCurrentConversation">
                      {{ t("agent.officialWebsite") }}
                    </button>
                    <button type="button" @click="openTranslateModal">
                      {{ t("agent.aiTranslateTitle") }}
                    </button>
                    <button type="button" @click="openMarkdownParseModal">
                      {{ t("agent.markdownParseTitle") }}
                    </button>
                    <button type="button" @click="copyCurrentConversation">
                      {{ t("agent.copyCurrentConversation") }}
                    </button>
                    <button
                      type="button"
                      @click="exportCurrentConversationMarkdown"
                    >
                      {{ t("agent.exportCurrentConversationMarkdown") }}
                    </button>
                    <button
                      type="button"
                      :disabled="conversationPosterLoading"
                      @click="shareConversationPoster"
                    >
                      {{
                        conversationPosterLoading
                          ? t("agent.generatingPoster")
                          : t("agent.shareCurrentConversation")
                      }}
                    </button>
                    <!--
                      「清空历史」只作用于当前会话，因此禁用条件按会话判定：
                      仅当前会话自身（主会话）正在生成时禁用。
                      同项目的其它会话、以及本会话下的子会话正在生成时不影响该按钮
                      ——它操作的是 currentSession 自身，主进程 clearSessionMessages
                      也只按该 sessionId 校验（activeRequests / startingRequests）。
                    -->
                    <button
                      type="button"
                      :disabled="!currentSession || isCurrentSessionPending"
                      @click="requestClearSessionHistory"
                    >
                      {{ t("agent.clearSessionHistory") }}
                    </button>
                  </div>
                </div>
              </div>

              <MessageAnchorsNav
                v-if="showMessageAnchors"
                ref="messageAnchorsNavRef"
                :anchors="userMessageAnchors"
                :active-anchor-id="activeUserAnchorId"
                :left-offset="sidebarWidth + 2"
                @select="handleUserAnchorSelect"
              />

              <div class="chat-scroll-buttons" @mousedown.stop @click.stop>
                <!--
                  会话区「滚动截屏」：这一列浮动按钮的**最上方**（设计稿红框处，
                  在「截图翻译」之上）。快捷键 ⌘⇧C，与主进程
                  `registerScrollCaptureShortcut()` 走同一条链路
                  （`screenshot:scroll-capture` → `triggerScrollCapture()`）。

                  为什么图标单独画一套：上面那枚「截图翻译」是「取景面 + 镜头」（一张静态图），
                  滚动截屏的语义是「取景面 + 向下延伸的第二块」，用「两个上下叠放的圆角框 +
                  向下的箭头」表达「这块画面会往下长」，一眼能与静态截图区分开。
                  仍然无文字，语义靠两行 tooltip（功能 + 操作方式）。
                -->
                <button
                  v-if="canScreenshot"
                  type="button"
                  class="session-scroll-capture-btn"
                  :aria-label="t('agent.scrollCaptureTooltip')"
                  @mouseenter="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.scrollCaptureTooltip'),
                    )
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                  @focus="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.scrollCaptureTooltip'),
                    )
                  "
                  @blur="hideProjectSideButtonTooltip"
                  @click="
                    hideProjectSideButtonTooltip();
                    handleScrollCapture();
                  "
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <!-- 上面那块：完整取景面（滚动截屏从这里开始抓） -->
                    <rect
                      x="2.9"
                      y="1.9"
                      width="10.2"
                      height="6.2"
                      rx="2"
                      stroke="currentColor"
                      stroke-width="1.35"
                    />
                    <!-- 下面那块：只画左右两条边 + 圆角底边，表示「画面还在往下继续」 -->
                    <path
                      d="M2.9 9.3v2.2a2.6 2.6 0 0 0 2.6 2.6h5a2.6 2.6 0 0 0 2.6-2.6V9.3"
                      stroke="currentColor"
                      stroke-width="1.35"
                      stroke-linecap="round"
                    />
                    <!-- 中间向下的小箭头：强调「滚动」这个动作本身 -->
                    <path
                      d="M8 7.05v3.1m0 0 1.15-1.15M8 10.15 6.85 9"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
                <!--
                  会话区「截图翻译」：紧接在「滚动截屏」下方（在音乐按钮之上）。
                  行为与主进程 ⌘⇧S 全局快捷键完全一致 —— 都落到 handleScreenshotTranslate()
                  → `screenshot:capture` → 主进程 triggerScreenshotCapture()，
                  不在这里另写一套截图逻辑，避免两条入口产生行为分叉（权限引导、浮层所在屏幕等）。
                  图标无文字，语义全靠悬浮 tooltip（两行）：
                  「截图翻译、编辑截图，快捷键：⌘ + ⇧ + S」/「直接按快捷键，之后框选图片即可」。
                -->
                <button
                  v-if="canScreenshot"
                  type="button"
                  class="session-screenshot-btn"
                  :aria-label="t('agent.screenshotTranslateTooltip')"
                  @mouseenter="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.screenshotTranslateTooltip'),
                    )
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                  @focus="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.screenshotTranslateTooltip'),
                    )
                  "
                  @blur="hideProjectSideButtonTooltip"
                  @click="
                    hideProjectSideButtonTooltip();
                    handleScreenshotTranslate();
                  "
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <!--
                      圆润版「截屏」图标，按“圆润一点”的要求重画：
                      只保留「整块取景面 + 中央镜头」两个元素，全部是圆弧，没有任何尖角 ——
                        · 取景面：2.7~13.3 的圆角矩形，rx 取 3.1（比常规小圆角大得多，
                          接近超椭圆的比例），看上去是一块柔和的「屏幕」而不是硬边取景框；
                        · 镜头：与取景面同心的圆形（r=2.2），中心再加一个实心小圆点，
                          表示「正在捕获这一屏」——这是截屏类图标里最直观的通用符号。
                      描边 1.35 + 圆形端帽，与这一列其它按钮（音乐 / 回到顶部 / 回到底部）的线条粗细一致；
                      16px 下只有两条圆弧，笔画少、留白足，缩到实际尺寸也不会糊成一团。
                    -->
                    <rect
                      x="2.7"
                      y="3.4"
                      width="10.6"
                      height="9.2"
                      rx="3.1"
                      stroke="currentColor"
                      stroke-width="1.35"
                    />
                    <circle
                      cx="8"
                      cy="8"
                      r="2.2"
                      stroke="currentColor"
                      stroke-width="1.35"
                    />
                    <circle cx="8" cy="8" r="0.8" fill="currentColor" />
                  </svg>
                </button>
                <!--
                  会话区「划词翻译」：紧接在「截图翻译」下方，与主进程 ⌥F 全局快捷键
                  同一条链路（`screenshot:selection` → triggerSelectionTranslate()）。

                  图标语义刻意与上方截图按钮区分开：那个是「取景面 + 镜头」，
                  这个是「一段被框住的文字」（三条横线 + 两侧竖线），
                  一眼能看出它是「对文字」而不是「对画面」。
                  仍然无文字，语义靠 tooltip（两行）：
                  「划词翻译，快捷键：⌥ + F」/「需要在任意软件内先选中一段文字，然后按 ⌥ + F 即可」。
                -->
                <button
                  v-if="canSelectionTranslate"
                  type="button"
                  class="session-select-translate-btn"
                  :aria-label="t('agent.selectionTranslateTooltip')"
                  @mouseenter="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.selectionTranslateTooltip'),
                    )
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                  @focus="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.selectionTranslateTooltip'),
                    )
                  "
                  @blur="hideProjectSideButtonTooltip"
                  @click="
                    hideProjectSideButtonTooltip();
                    handleSelectionTranslate();
                  "
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <path
                      d="M4.4 3.6H2.9v8.8h1.5M11.6 3.6h1.5v8.8h-1.5"
                      stroke="currentColor"
                      stroke-width="1.35"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M5.6 5.9h4.8M5.6 8h4.8M5.6 10.1h2.9"
                      stroke="currentColor"
                      stroke-width="1.35"
                      stroke-linecap="round"
                    />
                  </svg>
                </button>
                <!--
                  会话区背景音乐：接着「截图翻译」往下、仍是这一列浮动按钮（回到顶部 / 回到底部）
                  的上半部分（对应设计稿红框处的下一档）。
                  单击 = 播放/暂停；双击 = 随机切换到列表里的另一首；三击 = 打开「音乐」底部弹窗
                  （从下缓动上滑、占据界面下半部分的曲库面板）。
                  三击不再依赖原生 @dblclick：三击时浏览器会先派发一次 dblclick，
                  双击动作会抢在第三下之前执行，因此点击次数由 useBackgroundMusic 自己攒，
                  静默超过判定间隔后按最终次数结算（1 播放/暂停、2 切歌、3 打开曲库）。
                  音频链接为线上地址，播放时才实时加载（preload="none"）。
                  列表循环：一首播完自动随机换下一首接着播（不是同一首原地重播）。
                  首次播放也是随机挑一首开始，暂停后再次点击则沿当前曲目与进度继续。
                  这里只是「遥控器」：真正的 <audio> 常驻在应用根部（App.vue），
                  所以切换顶部 tab（Agent / 工作流 / Git-tree / 环境-软件 / 文档-写作）
                  导致本组件卸载重建时，背景音乐不会被打断。
                  只在窗口 1 显示：多开窗口各自是独立渲染进程，都会建自己的播放器；
                  允许每个窗口都能播就会出现多路音乐叠加，因此窗口 2+ 连按钮一起隐藏
                  （开关由 App.vue 按 windowNumber 通过 musicEnabled 传入）。
                -->
                <button
                  v-if="props.musicEnabled"
                  type="button"
                  class="session-music-btn"
                  :class="{ playing: musicPlaying, loading: musicLoading }"
                  :aria-label="t('agent.musicToggleTooltip')"
                  :aria-pressed="musicPlaying"
                  @mouseenter="
                    showProjectSideButtonTooltip(
                      $event,
                      musicPlaying
                        ? t('agent.musicPauseTooltip')
                        : t('agent.musicPlayTooltip'),
                    )
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                  @focus="
                    showProjectSideButtonTooltip(
                      $event,
                      musicPlaying
                        ? t('agent.musicPauseTooltip')
                        : t('agent.musicPlayTooltip'),
                    )
                  "
                  @blur="hideProjectSideButtonTooltip"
                  @click="
                    hideProjectSideButtonTooltip();
                    handleMusicButtonClick();
                  "
                >
                  <!--
                    播放态：与「音乐详情页」表头里那个圆形指示盘同一套语言 ——
                    留缺口的弧线顺时针匀速转动 + 中间四根波纹各自不同相位缓动。
                    悬浮时波纹让位给暂停图标（这一枚按钮单击就是暂停），
                    圆环继续转：既能看出「还在放」，也能看出「点一下就停」。
                    用 span 包一层而不是直接排在 button 里，是为了让圆圈整体
                    相对按钮居中，且圆环的旋转不影响图标位置。
                  -->
                  <span v-if="musicPlaying" class="session-music-disc" aria-hidden="true">
                    <svg class="session-music-ring" viewBox="0 0 36 36">
                      <!-- 外圈：留缺口的弧线（转动的就是它） -->
                      <circle
                        cx="18"
                        cy="18"
                        r="15.4"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-dasharray="21 76"
                      />
                      <!-- 内侧一小段：转起来与外圈形成节奏差，不至于像加载转圈 -->
                      <circle
                        cx="18"
                        cy="18"
                        r="12.4"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linecap="round"
                        stroke-dasharray="5 73"
                        opacity="0.55"
                      />
                    </svg>
                    <span class="session-music-wave"><i></i><i></i><i></i><i></i></span>
                    <span class="session-music-pause">
                      <svg viewBox="0 0 16 16">
                        <rect x="4.5" y="3.2" width="2.5" height="9.6" rx="1.05" fill="currentColor" />
                        <rect x="9" y="3.2" width="2.5" height="9.6" rx="1.05" fill="currentColor" />
                      </svg>
                    </span>
                  </span>
                  <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M5.1 3.05a.6.6 0 0 1 .91-.51l6.7 4.95a.6.6 0 0 1 0 .97l-6.7 4.95a.6.6 0 0 1-.91-.51V3.05Z"
                    />
                  </svg>
                </button>
                <button
                  v-show="canScrollToTop"
                  type="button"
                  class="chat-scroll-btn"
                  title="回到顶部"
                  aria-label="回到顶部"
                  @click="scrollChatToTop"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M8 4.5 3.8 8.7l.7.7L8 5.9l3.5 3.5.7-.7L8 4.5Z"
                    />
                  </svg>
                </button>
                <button
                  v-show="canScrollToBottom"
                  type="button"
                  class="chat-scroll-btn"
                  title="回到底部"
                  aria-label="回到底部"
                  @click="scrollChatToBottom"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M8 11.5 3.8 7.3l.7-.7L8 10.1l3.5-3.5.7.7L8 11.5Z"
                    />
                  </svg>
                </button>
              </div>


              <!--
                「沉淀技术文档」从右上角小工具菜单移到了这里（会话区右下角、最下方的圆形图标），
                只保留图标 + 悬浮 tooltip，不再占用小工具菜单。
                作用对象仍是当前主会话，禁用条件与菜单里的原按钮一致：
                主会话自身正在生成时禁用（同项目的其它会话 / 子会话在跑不影响）。
              -->
              <button
                type="button"
                class="session-tech-doc-btn"
                :disabled="!currentSession || isCurrentSessionPending"
                :aria-label="t('agent.techDocTooltip')"
                @mouseenter="
                  showProjectSideButtonTooltip($event, t('agent.techDocTooltip'))
                "
                @mouseleave="hideProjectSideButtonTooltip"
                @focus="
                  showProjectSideButtonTooltip($event, t('agent.techDocTooltip'))
                "
                @blur="hideProjectSideButtonTooltip"
                @click="
                  hideProjectSideButtonTooltip();
                  openTechnicalDocModal();
                "
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                  <path
                    d="M8.6 1.9H4.4A1.4 1.4 0 0 0 3 3.3v9.4a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V6.2L8.6 1.9Z"
                    stroke="currentColor"
                    stroke-width="1.2"
                    stroke-linejoin="round"
                  />
                  <path
                    d="M8.4 2.2v3.6h3.7"
                    stroke="currentColor"
                    stroke-width="1.2"
                    stroke-linejoin="round"
                  />
                  <path
                    d="M5.7 11.4v-2.6m0 0 1.5-1.5-1.5-1.5m0 3h3.4"
                    stroke="currentColor"
                    stroke-width="1.2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </button>
            </div>

            <div v-if="error" class="error-bar">
              {{ t("common.error", { message: error }) }}
              <button type="button" class="error-bar-close" @click="error = ''">
                ×
              </button>
            </div>

            <div
              class="composer-resizer"
              role="separator"
              aria-orientation="horizontal"
              :aria-valuenow="composerHeight"
              @mousedown="startComposerResize"
            />

            <div
              class="composer-wrap"
              :style="{ height: `${composerHeight}px` }"
            >
              <ChatComposer
                ref="composerRef"
                v-model="input"
                :pending-attachments="pendingAttachments"
                :config="config"
                :active-model="activeModel"
                :token-usage="currentTokenUsageTotal"
                :current-round-token-usage="currentRoundTokenUsage"
                :context-token-usage="currentTokenUsage"
                :context-content-length="currentContentLength"
                :is-pending="isCurrentSessionPending"
                :can-send="canSend"
                :enable-slash-commands="true"
                :git-branches="gitCommitBranches"
                :local-git-branches="gitCommitLocalBranches"
                :current-git-branch="gitCommitCurrentBranch"
                :project-root-path="contextProject?.rootPath ?? ''"
                :project-id="contextProject?.id ?? ''"
                :project-name="contextProject?.name ?? ''"
                :common-prompts="contextProject?.commonPrompts ?? []"
                :show-git-branch-operations="
                  currentProjectGitRepository === true
                "
                :git-branch-action-loading="gitBranchActionLoading"
                :slash-skills="slashSkills"
                :slash-mcp-servers="slashMcpServers"
                :slash-workspace-root="slashWorkspaceRoot"
                :attachment-preview-src="attachmentPreviewSrc"
                @height-change="handleComposerHeightChange"
                @trust-depth-change="handleTrustDepthChange"
                @reasoning-effort-change="handleReasoningEffortChange"
                @send="handleSend"
                @stop="handleStop"
                @switch-model="handleSwitchModel"
                @slash-file-picked="addSlashFileToMainChat"
                @git-commit-command="handleGitCommitCommand"
                @generate-git-commit-message="handleGenerateGitCommitMessage"
                @load-git-branches="handleLoadGitBranches"
                @switch-git-branch="handleSwitchComposerGitBranch"
                @create-git-branch="handleCreateComposerGitBranch"
                @common-prompts-changed="applyUpdatedProject"
                @open-code-review="openCodeReviewModal"
                @files-selected="handleFilesSelected"
                @remove-attachment="removePendingAttachment"
                @open-image="openPendingImage"
                @open-file="openFileAttachment"
                @open-code-review-result="openCodeReviewResultPreview"
                @paste="handlePaste"
                @keydown="handleKeydown"
                @input-blur="handleMainComposerInputBlur"
                @compositionstart="handleCompositionStart"
                @compositionend="handleCompositionEnd"
              />
            </div>
          </template>
        </div>
        <GitControlPanel
          :open="gitControlPanelOpen"
          :project-id="contextProject?.id ?? ''"
          :root-path="contextProject?.rootPath ?? ''"
          @close="closeGitControl"
        />
        <aside
          v-if="contextProject"
          class="parallel-demand-panel"
          :class="{ open: parallelPanelOpen }"
          :aria-hidden="!parallelPanelOpen"
          @pointerdown="activateGlobalSearchTarget('side')"
          @mousedown="activateGlobalSearchTarget('side')"
          @focusin="setPreferredGlobalSearchTarget('side')"
        >
          <div class="parallel-demand-shell">
            <div class="parallel-demand-inner">
              <aside
                class="parallel-demand-groups"
                :class="{ locked: isParallelRequirementQueueRunning }"
              >
                <div class="parallel-demand-add-group">
                  <!-- <input
                  v-model="parallelGroupDraft"
                  type="text"
                  placeholder="输入需求组名称"
                  @keydown.enter.prevent="addParallelRequirementGroup"
                /> -->
                  <button
                    type="button"
                    :disabled="isParallelRequirementQueueRunning"
                    @click="openParallelRequirementGroupModal"
                  >
                    + 分组
                  </button>
                </div>
                <input
                  v-model="parallelRequirementSearch"
                  class="parallel-demand-search"
                  type="search"
                  :disabled="isParallelRequirementQueueRunning"
                  placeholder="搜索需求名称 / 内容"
                />
                <p
                  v-if="parallelRequirementsError"
                  class="parallel-demand-error"
                >
                  {{ parallelRequirementsError }}
                </p>
                <p
                  v-else-if="parallelRequirementsLoading"
                  class="parallel-demand-empty"
                >
                  加载中...
                </p>
                <p
                  v-else-if="!parallelRequirementGroups.length"
                  class="parallel-demand-empty"
                >
                  暂无需求内容
                </p>
                <section
                  v-for="group in filteredParallelRequirementGroups"
                  :key="group.id"
                  class="parallel-demand-group"
                >
                  <h3>
                    <span
                      class="parallel-demand-group-title-meta"
                      @mouseenter="
                        showProjectSideButtonTooltip(
                          $event,
                          `需求组名称 ：${group.title}\n基线分支：${group.baselineBranch || '未设置'}`,
                        )
                      "
                      @mouseleave="hideProjectSideButtonTooltip"
                    >
                      {{ group.title }}
                      <small
                        v-if="group.baselineBranch"
                        class="parallel-demand-group-branch"
                        >{{ group.baselineBranch }}</small
                      >
                    </span>
                    <button
                      type="button"
                      class="parallel-demand-start-btn"
                      :class="{
                        running:
                          runningParallelRequirementQueueGroupId === group.id,
                      }"
                      :disabled="
                        isParallelRequirementQueueRunning ||
                        !parallelRequirementRunnableItems(group).length
                      "
                      @click="runParallelRequirementQueue(group, $event)"
                    >
                      <span
                        v-if="
                          runningParallelRequirementQueueGroupId === group.id
                        "
                        class="parallel-demand-start-spinner"
                        aria-hidden="true"
                      ></span>
                      <span>{{
                        runningParallelRequirementQueueGroupId === group.id
                          ? "执行中…"
                          : "开始执行"
                      }}</span>
                    </button>
                    <button
                      type="button"
                      class="parallel-demand-group-delete-btn"
                      title="删除分组"
                      :disabled="isParallelRequirementQueueRunning"
                      @click="deleteParallelRequirementGroup(group.id, $event)"
                    >
                      ×
                    </button>
                  </h3>
                  <div class="parallel-demand-items">
                    <div
                      v-for="item in group.items"
                      :key="item.id"
                      class="parallel-demand-item-row"
                      :class="{
                        active: selectedParallelRequirementId === item.id,
                        running:
                          runningParallelRequirementQueueItemId === item.id,
                        completed: isParallelRequirementCompleted(item),
                      }"
                      @click="selectParallelRequirement(item.id)"
                    >
                      <input
                        v-if="editingParallelRequirementId === item.id"
                        v-model="editingParallelRequirementTitle"
                        type="text"
                        class="parallel-demand-item-edit"
                        :disabled="isParallelRequirementQueueRunning"
                        autofocus
                        @click.stop
                        @keydown.enter.prevent="
                          commitEditParallelRequirement(item.id)
                        "
                        @keydown.esc.prevent="cancelEditParallelRequirement"
                        @blur="commitEditParallelRequirement(item.id)"
                      />
                      <button
                        v-else
                        type="button"
                        class="parallel-demand-item-title"
                        :disabled="isParallelRequirementQueueRunning"
                      >
                        <span>{{ item.title }}</span>
                        <small
                          v-if="item.targetBranch"
                          class="parallel-demand-item-branch"
                          >{{ item.targetBranch }}</small
                        >
                      </button>
                      <button
                        v-if="
                          editingParallelRequirementId !== item.id &&
                          !isParallelRequirementCompleted(item)
                        "
                        type="button"
                        class="parallel-demand-item-action complete"
                        :class="{
                          loading: completingParallelRequirementId === item.id,
                        }"
                        aria-label="完成需求"
                        :disabled="
                          isParallelRequirementQueueRunning ||
                          Boolean(completingParallelRequirementId) ||
                          Boolean(deletingParallelRequirementId)
                        "
                        @mouseenter="
                          showProjectSideButtonTooltip($event, '完成需求')
                        "
                        @mouseleave="hideProjectSideButtonTooltip"
                        @focus="
                          showProjectSideButtonTooltip($event, '完成需求')
                        "
                        @blur="hideProjectSideButtonTooltip"
                        @click="
                          hideProjectSideButtonTooltip();
                          openCompleteParallelRequirementConfirm(
                            item.id,
                            $event,
                          );
                        "
                      >
                        <span
                          v-if="completingParallelRequirementId === item.id"
                          class="parallel-demand-item-spinner"
                          aria-hidden="true"
                        ></span>
                        <span v-else>✓</span>
                      </button>
                      <span
                        v-else-if="isParallelRequirementCompleted(item)"
                        class="parallel-demand-completed-badge"
                        title="已完成"
                      >
                        已完成
                      </span>
                      <button
                        v-if="editingParallelRequirementId !== item.id"
                        type="button"
                        class="parallel-demand-item-action"
                        aria-label="编辑"
                        :disabled="
                          isParallelRequirementQueueRunning ||
                          isParallelRequirementCompleted(item)
                        "
                        @mouseenter="
                          showProjectSideButtonTooltip($event, '编辑')
                        "
                        @mouseleave="hideProjectSideButtonTooltip"
                        @focus="showProjectSideButtonTooltip($event, '编辑')"
                        @blur="hideProjectSideButtonTooltip"
                        @click="
                          hideProjectSideButtonTooltip();
                          startEditParallelRequirement(
                            item.id,
                            item.title,
                            $event,
                          );
                        "
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        class="parallel-demand-item-action danger"
                        :class="{
                          loading: deletingParallelRequirementId === item.id,
                        }"
                        aria-label="删除"
                        :disabled="
                          isParallelRequirementQueueRunning ||
                          Boolean(deletingParallelRequirementId) ||
                          Boolean(completingParallelRequirementId)
                        "
                        @mouseenter="
                          showProjectSideButtonTooltip($event, '删除')
                        "
                        @mouseleave="hideProjectSideButtonTooltip"
                        @focus="showProjectSideButtonTooltip($event, '删除')"
                        @blur="hideProjectSideButtonTooltip"
                        @click="
                          hideProjectSideButtonTooltip();
                          openDeleteParallelRequirementConfirm(item.id, $event);
                        "
                      >
                        <span
                          v-if="deletingParallelRequirementId === item.id"
                          class="parallel-demand-item-spinner danger"
                          aria-hidden="true"
                        ></span>
                        <span v-else>×</span>
                      </button>
                    </div>
                    <div class="parallel-demand-add-item">
                      <!-- <input
                      v-model="parallelItemDrafts[group.id]"
                      type="text"
                      placeholder="输入需求名称"
                      @keydown.enter.prevent="openParallelRequirementModal(group.id)"
                    /> -->
                      <button
                        type="button"
                        :disabled="isParallelRequirementQueueRunning"
                        @click="openParallelRequirementModal(group.id)"
                      >
                        + 需求
                      </button>
                    </div>
                  </div>
                </section>
                <p
                  v-if="parallelRequirementsSaving"
                  class="parallel-demand-saving"
                >
                  保存中...
                </p>
              </aside>
              <section
                class="parallel-requirement-detail"
                :class="{ locked: isParallelRequirementQueueRunning }"
              >
                <template v-if="selectedParallelRequirement">
                  <div
                    class="parallel-demand-tabs"
                    role="tablist"
                    aria-label="需求详情"
                  >
                    <button
                      type="button"
                      role="tab"
                      :aria-selected="parallelActiveTab === 'requirements'"
                      :class="{ active: parallelActiveTab === 'requirements' }"
                      :disabled="isParallelRequirementQueueRunning"
                      @click="parallelActiveTab = 'requirements'"
                    >
                      需求内容
                    </button>
                    <button
                      type="button"
                      role="tab"
                      :aria-selected="parallelActiveTab === 'subChat'"
                      :class="{ active: parallelActiveTab === 'subChat' }"
                      :disabled="isParallelRequirementQueueRunning"
                      @click="parallelActiveTab = 'subChat'"
                    >
                      隔离子会话
                    </button>
                  </div>
                  <div
                    v-if="parallelActiveTab === 'requirements'"
                    class="parallel-requirement-content-card"
                  >
                    <p>需求内容</p>
                    <h3>{{ selectedParallelRequirement.item.title }}</h3>
                    <div
                      v-if="selectedParallelRequirement.group.baselineBranch"
                      class="parallel-requirement-target-branch"
                    >
                      <span>基线分支</span>
                      <code>{{
                        selectedParallelRequirement.group.baselineBranch
                      }}</code>
                    </div>
                    <div
                      v-if="selectedParallelRequirement.item.targetBranch"
                      class="parallel-requirement-target-branch"
                    >
                      <span>目标分支</span>
                      <code>{{
                        selectedParallelRequirement.item.targetBranch
                      }}</code>
                    </div>
                    <div
                      class="parallel-requirement-composer-box"
                      @drop="handleParallelRequirementDrop"
                      @dragover.prevent
                    >
                      <div
                        v-if="parallelRequirementAttachmentsDraft.length"
                        class="parallel-requirement-composer-attachments"
                      >
                        <div
                          v-for="attachment in parallelRequirementAttachmentsDraft"
                          :key="attachment.id"
                          class="attachment-preview"
                          :class="[
                            attachment.kind,
                            `attachment-type-${pendingAttachmentType(attachment)}`,
                          ]"
                        >
                          <img
                            v-if="attachment.kind === 'image'"
                            class="attachment-preview-image"
                            data-copyable-image="true"
                            :src="attachmentPreviewSrc(attachment)"
                            :alt="attachment.name"
                            @click.stop="openPendingImage(attachment)"
                          />
                          <button
                            v-else
                            type="button"
                            class="attachment-preview-file"
                            :aria-label="`${t('agent.projectSideTabFileViewer')}: ${attachment.name}`"
                            @click.stop="openFileAttachment(attachment)"
                          >
                            <span
                              class="attachment-file-mark"
                              aria-hidden="true"
                              >{{ pendingAttachmentType(attachment) }}</span
                            >
                            <span class="attachment-file-copy">
                              <span class="attachment-preview-name">{{
                                attachment.name
                              }}</span>
                              <span class="attachment-preview-meta"
                                >{{ pendingAttachmentType(attachment) }} ·
                                {{ formatBytes(attachment.size) }}</span
                              >
                            </span>
                            <span
                              class="attachment-file-zoom"
                              aria-hidden="true"
                            >
                              <svg viewBox="0 0 16 16">
                                <circle
                                  cx="6.8"
                                  cy="6.8"
                                  r="3.8"
                                  fill="none"
                                  stroke="currentColor"
                                  stroke-width="1.5"
                                />
                                <path
                                  d="m9.7 9.7 3.2 3.2"
                                  fill="none"
                                  stroke="currentColor"
                                  stroke-width="1.5"
                                  stroke-linecap="round"
                                />
                              </svg>
                            </span>
                          </button>
                          <button
                            type="button"
                            class="attachment-remove"
                            title="移除附件"
                            :disabled="isParallelRequirementQueueRunning"
                            @click.stop="
                              removeParallelRequirementAttachment(attachment.id)
                            "
                          >
                            ×
                          </button>
                        </div>
                      </div>
                      <textarea
                        v-model="parallelRequirementContentDraft"
                        placeholder="请输入需求内容，可粘贴截图"
                        :disabled="isParallelRequirementQueueRunning"
                        @paste="handleParallelRequirementPaste"
                      />
                    </div>
                    <input
                      ref="parallelRequirementFileInputRef"
                      class="file-input-hidden"
                      type="file"
                      multiple
                      :disabled="isParallelRequirementQueueRunning"
                      @change="handleParallelRequirementFilesSelected"
                    />
                    <div class="parallel-requirement-composer-toolbar">
                      <div class="parallel-requirement-composer-left">
                        <button
                          type="button"
                          class="parallel-requirement-attach-btn"
                          title="上传文件 / 截图"
                          :disabled="isParallelRequirementQueueRunning"
                          @click="triggerParallelRequirementFilePick"
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path
                              d="M2.4 4.25c0-.76.61-1.37 1.37-1.37h2.06c.37 0 .73.15.99.41l.9.9c.18.18.42.28.67.28h3.84c.76 0 1.37.61 1.37 1.37v5.91c0 .76-.61 1.37-1.37 1.37H3.77c-.76 0-1.37-.61-1.37-1.37v-7.5Z"
                              fill="none"
                              stroke="currentColor"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              stroke-width="1.45"
                            />
                            <path
                              d="M8 7.05v3.6M6.2 8.85h3.6"
                              fill="none"
                              stroke="currentColor"
                              stroke-linecap="round"
                              stroke-width="1.45"
                            />
                          </svg>
                        </button>
                        <span>可粘贴截图</span>
                      </div>
                      <button
                        type="button"
                        class="parallel-requirement-save-btn"
                        :disabled="
                          parallelRequirementsSaving ||
                          isParallelRequirementQueueRunning
                        "
                        @click="saveParallelRequirementContent()"
                      >
                        {{ parallelRequirementsSaving ? "保存中..." : "保存" }}
                      </button>
                    </div>
                  </div>
                  <section
                    v-else-if="selectedParallelSideChatTab"
                    ref="parallelSideChatPanelEl"
                    class="parallel-sub-chat side-chat-tab-panel"
                  >
                    <header
                      class="side-chat-placeholder-head parallel-sub-chat-head"
                    >
                      <span class="side-chat-placeholder-label">{{
                        t("agent.projectSideTabSideChat")
                      }}</span>
                      <h3>
                        {{ contextProject.name }} /
                        {{ selectedParallelRequirement.item.title }} / 子会话
                      </h3>
                      <button
                        v-if="selectedParallelSideChatTab.sessionId"
                        type="button"
                        class="side-chat-archive-btn"
                        :aria-label="t('agent.archiveSession')"
                        :disabled="
                          isParallelChildSessionArchiveDisabled(
                            selectedParallelSideChatTab,
                          )
                        "
                        :title="
                          parallelChildSessionArchiveTooltip(
                            selectedParallelSideChatTab,
                          ) || t('agent.archiveSession')
                        "
                        @click="archiveParallelChildSession"
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                          <path
                            d="M3 2.5h10l1 2.6v7.4A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5V5.1l1-2.6Z"
                            stroke="currentColor"
                            stroke-width="1.2"
                            stroke-linejoin="round"
                          />
                          <path
                            d="M2.5 5.1h11M6 8h4"
                            stroke="currentColor"
                            stroke-width="1.2"
                            stroke-linecap="round"
                          />
                        </svg>
                        <span>{{ t("agent.archive") }}</span>
                      </button>
                    </header>
                    <div
                      ref="parallelSideChatMessagesEl"
                      class="side-chat-messages parallel-sub-chat-messages"
                      @scroll="
                        handleSideChatMessagesScroll(
                          selectedParallelSideChatTab.id,
                        )
                      "
                    >
                      <div
                        :ref="
                          (el) =>
                            setSideMessagesSearchRootRef(
                              selectedParallelSideChatTab?.id ?? '',
                              el,
                            )
                        "
                        class="chat-search-root"
                      >
                        <ChatMessageList
                          class="side-chat-message-list"
                          :messages="
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .session?.messages ?? []
                          "
                          :is-pending="
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .pending
                          "
                          :empty-text="t('agent.projectSideChatHint')"
                          :pending-process-blocks="
                            sideChatProcessBlocks(
                              selectedParallelSideChatTab.id,
                            )
                          "
                          :pending-live-content="
                            sideChatLiveContent(selectedParallelSideChatTab.id)
                          "
                          :pending-model-round="
                            sideChatModelRound(selectedParallelSideChatTab.id)
                          "
                          :pending-model-round-max="
                            sideChatModelRoundMax(
                              selectedParallelSideChatTab.id,
                            )
                          "
                          :pending-started-at="
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .pendingStartedAt
                          "
                          :pending-supplemented="
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .pendingSupplemented
                          "
                          :pending-finishing="
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .pendingFinishing
                          "
                          :request-turn-supplement="
                            parallelTurnSupplementHandler
                          "
                          :request-turn-finish="parallelTurnFinishHandler"
                          :pending-file-changes="
                            sideChatPendingFileChanges(
                              selectedParallelSideChatTab.id,
                            )
                          "
                          :project-root="activeProjectSideRootPath"
                          :project-id="contextProject?.id ?? ''"
                          :editable-message-id="
                            editableSideChatMessageId(
                              selectedParallelSideChatTab.id,
                            )
                          "
                          :show-delete-message="
                            !sideChatDraft(selectedParallelSideChatTab.id)
                              .pending && !isParallelRequirementQueueRunning
                          "
                          :is-work-process-open="isWorkProcessOpen"
                          :message-copy-text="messageCopyText"
                          @update-work-process-open="setWorkProcessOpen"
                          @copy-message="copyMessage"
                          @edit-message="handleEditParallelSideChatMessage"
                          @delete-message="requestDeleteParallelSideChatMessage"
                          @open-search-settings="openSearchSettings"
                          @open-file="openFileAttachment"
                          @text-selection="
                            (payload) =>
                              handleChatTextSelection('side', payload)
                          "
                          @clear-text-selection="clearChatTextSelection"
                          @continue-ask="
                            (text) =>
                              sendParallelChatMessage({
                                content: text,
                                attachments: [],
                              })
                          "
                          @select-follow-up="
                            sendParallelChatMessage({
                              content: $event,
                              attachments: [],
                            })
                          "
                        />
                      </div>
                    </div>
                    <div
                      v-if="sideChatDraft(selectedParallelSideChatTab.id).error"
                      class="error-bar side-chat-error"
                    >
                      {{
                        t("common.error", {
                          message: sideChatDraft(selectedParallelSideChatTab.id)
                            .error,
                        })
                      }}
                    </div>
                    <div
                      class="composer-resizer side-chat-composer-resizer"
                      role="separator"
                      aria-orientation="horizontal"
                      :aria-valuenow="
                        sideChatDraft(selectedParallelSideChatTab.id)
                          .composerHeight
                      "
                      @mousedown="
                        startSideChatComposerResize(
                          $event,
                          selectedParallelSideChatTab.id,
                        )
                      "
                    />
                    <div
                      class="composer-wrap side-chat-composer-wrap"
                      :style="{
                        height: `${sideChatDraft(selectedParallelSideChatTab.id).composerHeight}px`,
                      }"
                    >
                      <ChatComposer
                        v-model="
                          sideChatDraft(selectedParallelSideChatTab.id).input
                        "
                        :pending-attachments="
                          sideChatDraft(selectedParallelSideChatTab.id)
                            .pendingAttachments
                        "
                        :config="config"
                        :active-model="activeModel"
                        :token-usage="
                          sideChatTokenUsageTotal(
                            selectedParallelSideChatTab.id,
                          )
                        "
                        :current-round-token-usage="
                          sideChatCurrentRoundTokenUsage(
                            selectedParallelSideChatTab.id,
                          )
                        "
                        :context-token-usage="
                          sideChatTokenUsage(selectedParallelSideChatTab.id)
                        "
                        :context-content-length="
                          sideChatContentLength(selectedParallelSideChatTab.id)
                        "
                        :is-pending="
                          sideChatDraft(selectedParallelSideChatTab.id).pending
                        "
                        :can-send="
                          !isParallelRequirementQueueRunning &&
                          Boolean(
                            sideChatDraft(
                              selectedParallelSideChatTab.id,
                            ).input.trim() ||
                            sideChatDraft(selectedParallelSideChatTab.id)
                              .pendingAttachments.length,
                          )
                        "
                        :disabled="isParallelRequirementQueueRunning"
                        :hide-model-picker="true"
                        :enable-slash-commands="true"
                        :git-branches="gitCommitBranches"
                        :local-git-branches="gitCommitLocalBranches"
                        :current-git-branch="gitCommitCurrentBranch"
                        :project-root-path="activeProjectSideRootPath"
                        :project-id="contextProject?.id ?? ''"
                        :project-name="contextProject?.name ?? ''"
                        :common-prompts="contextProject?.commonPrompts ?? []"
                        :slash-skills="slashSkills"
                        :slash-mcp-servers="slashMcpServers"
                        :slash-workspace-root="activeProjectSideRootPath"
                        :attachment-preview-src="attachmentPreviewSrc"
                        @height-change="
                          (height) =>
                            handleSideChatComposerHeightChange(
                              selectedParallelSideChatTab!.id,
                              height,
                            )
                        "
                        @trust-depth-change="handleTrustDepthChange"
                        @git-commit-command="handleGitCommitCommand"
                        @generate-git-commit-message="
                          handleGenerateGitCommitMessage
                        "
                        @load-git-branches="handleLoadGitBranches"
                        @common-prompts-changed="applyUpdatedProject"
                        @send="
                          (chips) =>
                            sendParallelChatMessage({
                              content: sideChatDraft(
                                selectedParallelSideChatTab!.id,
                              ).input,
                              slashChips: chips,
                            })
                        "
                        @slash-file-picked="
                          (item) =>
                            addSlashFileToParallelChat(
                              selectedParallelSideChatTab!.id,
                              item,
                            )
                        "
                        @stop="stopParallelChatMessage"
                        @files-selected="handleParallelSideChatFilesSelected"
                        @remove-attachment="
                          (id) =>
                            removeSideChatAttachment(
                              selectedParallelSideChatTab!.id,
                              id,
                            )
                        "
                        @open-image="openPendingImage"
                        @open-file="openFileAttachment"
                        @paste="handleParallelSideChatPaste"
                        @keydown="handleParallelSideChatKeydown"
                        @input-blur="
                          handleSideChatInputBlur(
                            selectedParallelSideChatTab!.id,
                          )
                        "
                        @compositionstart="handleCompositionStart"
                        @compositionend="handleCompositionEnd"
                      />
                    </div>
                  </section>
                </template>
                <div v-else class="parallel-requirement-detail-empty">
                  点击左侧某个需求后，查看需求内容和子会话
                </div>
              </section>
            </div>
          </div>
        </aside>
        <aside
          v-if="contextProject"
          class="project-side-panel"
          :class="{
            open: projectSidePanelOpen,
            resizing: projectSidePanelResizing,
          }"
          :style="{
            '--project-side-panel-width': projectSidePanelOpen
              ? `${projectSidePanelWidth}px`
              : '0px',
          }"
          :aria-hidden="!projectSidePanelOpen"
        >
          <div
            class="project-side-resizer"
            role="separator"
            aria-orientation="vertical"
            :aria-valuemin="PROJECT_SIDE_PANEL_WIDTH_MIN"
            :aria-valuemax="PROJECT_SIDE_PANEL_WIDTH_MAX"
            :aria-valuenow="projectSidePanelWidth"
            @mousedown="startProjectSidePanelResize"
          />
          <div class="project-side-panel-inner">
            <header class="project-side-tabs-head">
              <div
                class="project-side-tabs"
                role="tablist"
                :aria-label="t('agent.projectSideTabsLabel')"
                @dragover="handleProjectSideTabsContainerDragOver"
                @drop="handleProjectSideTabDrop"
              >
                <div
                  v-for="tab in projectSideTabs"
                  :key="tab.id"
                  class="project-side-tab"
                  :data-tab-id="tab.id"
                  :class="{
                    active: activeProjectSideTabId === tab.id,
                    dragging: draggingProjectSideTabId === tab.id,
                    'drop-before': isProjectSideTabDropBefore(tab),
                    'drop-after': isProjectSideTabDropAfter(tab),
                  }"
                  :draggable="editingProjectSideTabId !== tab.id"
                  @dragstart="handleProjectSideTabDragStart(tab, $event)"
                  @dragover="handleProjectSideTabDragOver(tab, $event)"
                  @drop="handleProjectSideTabDrop($event)"
                  @dragend="handleProjectSideTabDragEnd"
                  @contextmenu="showProjectSideTabContextMenu(tab, $event)"
                >
                  <input
                    v-if="editingProjectSideTabId === tab.id"
                    :ref="(el) => setProjectSideTabInputRef(tab.id, el)"
                    v-model="editingProjectSideTabTitle"
                    class="project-side-tab-input"
                    type="text"
                    :placeholder="t('agent.projectSideTabTitlePlaceholder')"
                    autofocus
                    @click.stop
                    @compositionstart="
                      handleProjectSideTabTitleCompositionStart
                    "
                    @compositionend="handleProjectSideTabTitleCompositionEnd"
                    @keydown.enter="handleProjectSideTabTitleEnter(tab, $event)"
                    @keydown.esc.prevent="cancelEditProjectSideTab"
                    @blur="commitEditProjectSideTab(tab)"
                  />
                  <button
                    v-else
                    type="button"
                    class="project-side-tab-main"
                    role="tab"
                    :aria-selected="activeProjectSideTabId === tab.id"
                    @click="activateProjectSideTab(tab)"
                    :title="busyDisabledTooltip || projectSideTabTitle(tab)"
                    @dblclick.stop="startEditProjectSideTab(tab)"
                  >
                    <span class="project-side-tab-icon" aria-hidden="true">
                      <svg v-if="tab.type === 'terminal'" viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5v-9Zm1 0v9A.5.5 0 0 0 4 13h8a.5.5 0 0 0 .5-.5v-9A.5.5 0 0 0 12 3H4a.5.5 0 0 0-.5.5Zm2.15 2.15a.5.5 0 0 1 .7 0l1.5 1.5a.5.5 0 0 1 0 .7l-1.5 1.5a.5.5 0 1 1-.7-.7L6.79 7.5 5.65 6.35a.5.5 0 0 1 0-.7ZM8.5 9.5A.5.5 0 0 1 9 9h2a.5.5 0 0 1 0 1H9a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                      <svg
                        v-else-if="tab.type === 'browser'"
                        viewBox="0 0 16 16"
                      >
                        <path
                          fill="currentColor"
                          d="M8 1.5A6.5 6.5 0 1 0 8 14.5 6.5 6.5 0 0 0 8 1.5Zm0 1c.72 0 1.46 1.04 1.86 2.75H6.14C6.54 3.54 7.28 2.5 8 2.5Zm-2.05 3.75h4.1c.06.55.1 1.14.1 1.75s-.04 1.2-.1 1.75h-4.1A15.7 15.7 0 0 1 5.85 8c0-.61.04-1.2.1-1.75Zm.19 4.5h3.72C9.46 12.46 8.72 13.5 8 13.5s-1.46-1.04-1.86-2.75Zm4.77 0h1.76a5.53 5.53 0 0 1-2.6 2.24c.35-.56.64-1.32.84-2.24Zm2.17-1h-2.02c.06-.56.09-1.15.09-1.75s-.03-1.19-.09-1.75h2.02c.27.54.42 1.13.42 1.75s-.15 1.21-.42 1.75Zm-.41-4.5h-1.76a8.2 8.2 0 0 0-.84-2.24 5.53 5.53 0 0 1 2.6 2.24Zm-6.74-2.24a8.2 8.2 0 0 0-.84 2.24H3.33a5.53 5.53 0 0 1 2.6-2.24Zm-3.01 3.24h2.02c-.06.56-.09 1.15-.09 1.75s.03 1.19.09 1.75H2.92A5.43 5.43 0 0 1 2.5 8c0-.62.15-1.21.42-1.75Zm.41 4.5h1.76c.2.92.49 1.68.84 2.24a5.53 5.53 0 0 1-2.6-2.24Z"
                        />
                      </svg>
                      <svg
                        v-else-if="tab.type === 'file_viewer'"
                        viewBox="0 0 16 16"
                      >
                        <path
                          fill="currentColor"
                          d="M3 1.5h6.3L13 5.2v9.3H3v-13Zm1 1v11h8V6H8.5V2.5H4Zm5.5.7V5h1.8L9.5 3.2ZM5.5 8A.5.5 0 0 1 6 7.5h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Zm0 2.5A.5.5 0 0 1 6 10h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                      <svg
                        v-else-if="tab.type === 'code_editor'"
                        viewBox="0 0 16 16"
                      >
                        <path
                          d="M5.4 4.4 2.6 8l2.8 3.6M10.6 4.4 13.4 8l-2.8 3.6M9.35 3.6 6.65 12.4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.35"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                      <svg v-else viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M8 2a6 6 0 0 0-5.2 9l-.7 2.35a.5.5 0 0 0 .62.62l2.35-.7A6 6 0 1 0 8 2Zm0 1a5 5 0 1 1-2.58 9.28.5.5 0 0 0-.4-.05l-1.68.5.5-1.68a.5.5 0 0 0-.05-.4A5 5 0 0 1 8 3Zm-2.5 4.5A.5.5 0 0 1 6 7h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Zm0 2A.5.5 0 0 1 6 9h2.8a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                    </span>
                    <span>{{ projectSideTabTitle(tab) }}</span>
                  </button>
                  <button
                    v-if="
                      tab.type === 'side_chat' &&
                      editingProjectSideTabId !== tab.id
                    "
                    type="button"
                    class="project-side-tab-edit"
                    :aria-label="t('agent.projectSideTabRename')"
                    :title="t('agent.projectSideTabRename')"
                    @mouseenter="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.projectSideTabRename'),
                      )
                    "
                    @mouseleave="hideProjectSideButtonTooltip"
                    @focus="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.projectSideTabRename'),
                      )
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click.stop="
                      hideProjectSideButtonTooltip();
                      startEditProjectSideTab(tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M11.95 1.8a1.6 1.6 0 0 1 2.25 2.25l-.72.72-2.25-2.25.72-.72ZM10.52 3.23l2.25 2.25-6.9 6.9-2.45.2.2-2.45 6.9-6.9ZM3 13.5h10a.5.5 0 0 1 0 1H3a.5.5 0 0 1 0-1Z"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="project-side-tab-close"
                    :aria-label="
                      tab.type === 'side_chat'
                        ? t('agent.projectSideTabDelete')
                        : t('agent.projectSideTabClose')
                    "
                    :disabled="isProjectSideTabCloseDisabled(tab)"
                    :title="
                      tab.type === 'side_chat'
                        ? projectSideTabCloseTooltip(tab) ||
                          t('agent.projectSideTabDelete')
                        : projectSideTabCloseTooltip(tab) ||
                          t('agent.projectSideTabClose')
                    "
                    @mouseenter="
                      showProjectSideButtonTooltip(
                        $event,
                        tab.type === 'side_chat'
                          ? projectSideTabCloseTooltip(tab) ||
                              t('agent.projectSideTabDelete')
                          : projectSideTabCloseTooltip(tab) ||
                              t('agent.projectSideTabClose'),
                      )
                    "
                    @mouseleave="hideProjectSideButtonTooltip"
                    @focus="
                      showProjectSideButtonTooltip(
                        $event,
                        tab.type === 'side_chat'
                          ? projectSideTabCloseTooltip(tab) ||
                              t('agent.projectSideTabDelete')
                          : projectSideTabCloseTooltip(tab) ||
                              t('agent.projectSideTabClose'),
                      )
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click.stop="
                      hideProjectSideButtonTooltip();
                      requestCloseProjectSideTab(tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Z"
                      />
                    </svg>
                  </button>
                </div>
              </div>
              <div class="project-side-add-wrap">
                <button
                  type="button"
                  class="project-side-add-tab"
                  :aria-expanded="showProjectSideTabMenu"
                  :aria-label="t('agent.projectSideTabAdd')"
                  :aria-disabled="isCurrentConversationBusy"
                  @mouseenter="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.projectSideTabAdd'),
                    )
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                  @focus="
                    showProjectSideButtonTooltip(
                      $event,
                      t('agent.projectSideTabAdd'),
                    )
                  "
                  @blur="hideProjectSideButtonTooltip"
                  @click="
                    hideProjectSideButtonTooltip();
                    showProjectSideTabMenu = !showProjectSideTabMenu;
                  "
                >
                  +
                </button>
                <div
                  v-if="showProjectSideTabMenu"
                  class="project-side-tab-menu"
                  @click.stop
                >
                  <button type="button" @click="addProjectSideTab('terminal')">
                    <span class="project-side-menu-icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5v-9Zm1 0v9A.5.5 0 0 0 4 13h8a.5.5 0 0 0 .5-.5v-9A.5.5 0 0 0 12 3H4a.5.5 0 0 0-.5.5Zm2.15 2.15a.5.5 0 0 1 .7 0l1.5 1.5a.5.5 0 0 1 0 .7l-1.5 1.5a.5.5 0 1 1-.7-.7L6.79 7.5 5.65 6.35a.5.5 0 0 1 0-.7ZM8.5 9.5A.5.5 0 0 1 9 9h2a.5.5 0 0 1 0 1H9a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                    </span>
                    <strong>{{ t("agent.projectSideTabTerminal") }}</strong>
                  </button>
                  <button type="button" @click="addProjectSideTab('side_chat')">
                    <span class="project-side-menu-icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M8 2a6 6 0 0 0-5.2 9l-.7 2.35a.5.5 0 0 0 .62.62l2.35-.7A6 6 0 1 0 8 2Zm0 1a5 5 0 1 1-2.58 9.28.5.5 0 0 0-.4-.05l-1.68.5.5-1.68a.5.5 0 0 0-.05-.4A5 5 0 0 1 8 3Zm-.5 2.75a.5.5 0 0 1 1 0V7.5h1.75a.5.5 0 0 1 0 1H8.5v1.75a.5.5 0 0 1-1 0V8.5H5.75a.5.5 0 0 1 0-1H7.5V5.75Z"
                        />
                      </svg>
                    </span>
                    <strong>{{ t("agent.projectSideTabSideChat") }}</strong>
                  </button>
                  <button type="button" @click="addProjectSideTab('browser')">
                    <span class="project-side-menu-icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M8 1.5A6.5 6.5 0 1 0 8 14.5 6.5 6.5 0 0 0 8 1.5Zm0 1c.72 0 1.46 1.04 1.86 2.75H6.14C6.54 3.54 7.28 2.5 8 2.5Zm-2.05 3.75h4.1c.06.55.1 1.14.1 1.75s-.04 1.2-.1 1.75h-4.1A15.7 15.7 0 0 1 5.85 8c0-.61.04-1.2.1-1.75Zm.19 4.5h3.72C9.46 12.46 8.72 13.5 8 13.5s-1.46-1.04-1.86-2.75Zm4.77 0h1.76a5.53 5.53 0 0 1-2.6 2.24c.35-.56.64-1.32.84-2.24Zm2.17-1h-2.02c.06-.56.09-1.15.09-1.75s-.03-1.19-.09-1.75h2.02c.27.54.42 1.13.42 1.75s-.15 1.21-.42 1.75Zm-.41-4.5h-1.76a8.2 8.2 0 0 0-.84-2.24 5.53 5.53 0 0 1 2.6 2.24Zm-6.74-2.24a8.2 8.2 0 0 0-.84 2.24H3.33a5.53 5.53 0 0 1 2.6-2.24Zm-3.01 3.24h2.02c-.06.56-.09 1.15-.09 1.75s.03 1.19.09 1.75H2.92A5.43 5.43 0 0 1 2.5 8c0-.62.15-1.21.42-1.75Zm.41 4.5h1.76c.2.92.49 1.68.84 2.24a5.53 5.53 0 0 1-2.6-2.24Z"
                        />
                      </svg>
                    </span>
                    <strong>{{ t("agent.projectSideTabBrowser") }}</strong>
                  </button>
                  <button
                    type="button"
                    @click="addProjectSideTab('file_viewer')"
                  >
                    <span
                      class="project-side-menu-icon file-viewer-menu-icon"
                      aria-hidden="true"
                    >
                      <svg viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M3 1.5h6.3L13 5.2v9.3H3v-13Zm1 1v11h8V6H8.5V2.5H4Zm5.5.7V5h1.8L9.5 3.2ZM5.5 8A.5.5 0 0 1 6 7.5h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Zm0 2.5A.5.5 0 0 1 6 10h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                    </span>
                    <strong>{{ t("agent.projectSideTabFileViewer") }}</strong>
                  </button>
                  <button
                    v-if="
                      !projectSideTabs.some((tab) => tab.type === 'code_editor')
                    "
                    type="button"
                    @click="addProjectSideTab('code_editor')"
                  >
                    <span
                      class="project-side-menu-icon code-editor-menu-icon"
                      aria-hidden="true"
                    >
                      <svg viewBox="0 0 16 16" fill="none">
                        <path
                          d="M5.4 4.4 2.6 8l2.8 3.6M10.6 4.4 13.4 8l-2.8 3.6M9.35 3.6 6.65 12.4"
                          stroke="currentColor"
                          stroke-width="1.35"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </span>
                    <strong>{{ t("agent.projectSideTabCodeEditor") }}</strong>
                  </button>
                </div>
              </div>
              <button
                type="button"
                class="project-side-close"
                :aria-label="t('agent.collapseProjectPanel')"
                @mouseenter="
                  showProjectSideButtonTooltip(
                    $event,
                    t('agent.collapseProjectPanel'),
                  )
                "
                @mouseleave="hideProjectSideButtonTooltip"
                @click="
                  hideProjectSideButtonTooltip();
                  projectSidePanelOpen = false;
                "
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M2.5 3A1.5 1.5 0 0 1 4 1.5h8A1.5 1.5 0 0 1 13.5 3v10A1.5 1.5 0 0 1 12 14.5H4A1.5 1.5 0 0 1 2.5 13V3Zm1.5-.5A.5.5 0 0 0 3.5 3v10a.5.5 0 0 0 .5.5h5v-11H4Zm6 0v11h2a.5.5 0 0 0 .5-.5V3a.5.5 0 0 0-.5-.5h-2Zm1.15 4.15a.5.5 0 0 1 0 .7L10.5 8l.65.65a.5.5 0 0 1-.7.7l-1-1a.5.5 0 0 1 0-.7l1-1a.5.5 0 0 1 .7 0Z"
                  />
                </svg>
              </button>
            </header>

            <section
              v-if="!projectSideTabs.length && emptyShow"
              class="project-side-empty"
            >
              <div class="project-side-empty-card">
                <!-- <p class="project-side-eyebrow">{{ t('agent.projectSideTabsLabel') }}</p> -->
                <h3>{{ t("agent.projectSideEmptyTitle") }}</h3>
                <p>{{ t("agent.projectSideEmptyDesc") }}</p>
                <div class="project-side-empty-actions">
                  <button
                    type="button"
                    class="project-side-empty-option"
                    @click="addProjectSideTab('terminal')"
                  >
                    <span class="project-side-empty-icon" aria-hidden="true"
                      >⌁</span
                    >
                    <span>
                      <strong>{{ t("agent.projectSideTabTerminal") }}</strong>
                      <small>{{ t("agent.projectSideTerminalHint") }}</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="project-side-empty-option"
                    @click="addProjectSideTab('side_chat')"
                  >
                    <span class="project-side-empty-icon" aria-hidden="true"
                      >⊕</span
                    >
                    <span>
                      <strong>{{ t("agent.projectSideTabSideChat") }}</strong>
                      <small>{{ t("agent.projectSideChatHint") }}</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="project-side-empty-option"
                    @click="addProjectSideTab('browser')"
                  >
                    <span class="project-side-empty-icon" aria-hidden="true"
                      >◎</span
                    >
                    <span>
                      <strong>{{ t("agent.projectSideTabBrowser") }}</strong>
                      <small>{{ t("agent.projectSideBrowserHint") }}</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="project-side-empty-option"
                    @click="addProjectSideTab('file_viewer')"
                  >
                    <span
                      class="project-side-empty-icon file-viewer-empty-option-icon"
                      aria-hidden="true"
                    >
                      <svg viewBox="0 0 16 16">
                        <path
                          fill="currentColor"
                          d="M3 1.5h6.3L13 5.2v9.3H3v-13Zm1 1v11h8V6H8.5V2.5H4Zm5.5.7V5h1.8L9.5 3.2ZM5.5 8A.5.5 0 0 1 6 7.5h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Zm0 2.5A.5.5 0 0 1 6 10h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Z"
                        />
                      </svg>
                    </span>
                    <span>
                      <strong>{{ t("agent.projectSideTabFileViewer") }}</strong>
                      <small>{{ t("agent.projectSideFileViewerHint") }}</small>
                    </span>
                  </button>
                  <button
                    v-if="
                      !projectSideTabs.some((tab) => tab.type === 'code_editor')
                    "
                    type="button"
                    class="project-side-empty-option"
                    @click="addProjectSideTab('code_editor')"
                  >
                    <span
                      class="project-side-empty-icon code-editor-empty-option-icon"
                      aria-hidden="true"
                    >
                      <svg viewBox="0 0 16 16" fill="none">
                        <path
                          d="M5.4 4.4 2.6 8l2.8 3.6M10.6 4.4 13.4 8l-2.8 3.6M9.35 3.6 6.65 12.4"
                          stroke="currentColor"
                          stroke-width="1.35"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </span>
                    <span>
                      <strong>{{ t("agent.projectSideTabCodeEditor") }}</strong>
                      <small>{{ t("agent.projectSideCodeEditorHint") }}</small>
                    </span>
                  </button>
                </div>
              </div>
            </section>

            <ProjectFileViewerPanel
              v-for="panel in cachedProjectSideFileViewerPanels"
              v-show="
                currentSession?.id === panel.sessionId &&
                activeProjectSideTabId === panel.tab.id
              "
              :key="`${panel.sessionId}:${panel.tab.id}`"
              class="project-side-tab-panel file-viewer-tab-panel"
              :attachment="panel.tab.fileViewerAttachment"
              :enable-html-browser-open="true"
              :root-path="projectSideSessionCaches[panel.sessionId]?.rootPath"
              :file-path="panel.tab.fileViewerPath"
            />

            <section
              v-for="panel in cachedProjectSideCodeEditorPanels"
              v-show="
                currentSession?.id === panel.sessionId &&
                activeProjectSideTabId === panel.tab.id
              "
              :key="`${panel.sessionId}:${panel.tab.id}`"
              class="project-side-tab-panel code-editor-tab-panel"
            >
              <ProjectCodeEditor
                :root-path="
                  projectSideSessionCaches[panel.sessionId]?.rootPath ??
                  contextProject?.rootPath ??
                  ''
                "
                :open-target="codeEditorOpenTarget"
              />
            </section>

            <ProjectTerminalPanel
              v-for="panel in cachedProjectSideTerminalPanels"
              v-show="
                currentSession?.id === panel.sessionId &&
                activeProjectSideTabId === panel.tab.id
              "
              :key="`${panel.sessionId}:${panel.tab.id}`"
              :ref="
                (el) =>
                  setTerminalPanelRef(`${panel.sessionId}:${panel.tab.id}`, el)
              "
              :cache-key="panel.tab.id"
              :root-path="panel.rootPath"
              :ai-controlled="activeTerminalControlTabId === panel.tab.id"
              :active="
                projectSidePanelOpen &&
                currentSession?.id === panel.sessionId &&
                activeProjectSideTabId === panel.tab.id
              "
              @pointerdown="activateGlobalSearchTarget('terminal')"
              @mousedown="activateGlobalSearchTarget('terminal')"
              @focusin="setPreferredGlobalSearchTarget('terminal')"
              @request-search="
                activateGlobalSearchTarget('terminal');
                openGlobalSearch('terminal');
              "
            />

            <section
              v-for="panel in cachedProjectSideBrowserPanels"
              v-show="
                currentSession?.id === panel.sessionId &&
                activeProjectSideTabId === panel.tab.id
              "
              :key="`${panel.sessionId}:${panel.tab.id}`"
              class="project-side-tab-panel browser-tab-panel"
              @pointerdown="activateGlobalSearchTarget('browser')"
              @mousedown="activateGlobalSearchTarget('browser')"
              @focusin="setPreferredGlobalSearchTarget('browser')"
            >
              <form
                class="browser-toolbar"
                @submit.prevent="loadBrowserTab(panel.tab)"
              >
                <span
                  class="browser-nav-tooltip-wrap"
                  @mouseenter="
                    showProjectSideButtonTooltip($event, t('common.back'))
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                >
                  <button
                    type="button"
                    class="browser-nav-btn"
                    :aria-label="t('common.back')"
                    :disabled="!panel.tab.canGoBack"
                    @focus="
                      showProjectSideButtonTooltip($event, t('common.back'))
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click="
                      hideProjectSideButtonTooltip();
                      goBrowserBack(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M9.85 3.15a.5.5 0 0 1 0 .7L6.71 7H12.5a.5.5 0 0 1 0 1H6.71l3.14 3.15a.5.5 0 0 1-.7.7l-4-4a.5.5 0 0 1 0-.7l4-4a.5.5 0 0 1 .7 0Z"
                      />
                    </svg>
                  </button>
                </span>
                <span
                  class="browser-nav-tooltip-wrap"
                  @mouseenter="showProjectSideButtonTooltip($event, '前进')"
                  @mouseleave="hideProjectSideButtonTooltip"
                >
                  <button
                    type="button"
                    class="browser-nav-btn"
                    aria-label="前进"
                    :disabled="!panel.tab.canGoForward"
                    @focus="showProjectSideButtonTooltip($event, '前进')"
                    @blur="hideProjectSideButtonTooltip"
                    @click="
                      hideProjectSideButtonTooltip();
                      goBrowserForward(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M6.15 3.15a.5.5 0 0 0 0 .7L9.29 7H3.5a.5.5 0 0 0 0 1h5.79l-3.14 3.15a.5.5 0 0 0 .7.7l4-4a.5.5 0 0 0 0-.7l-4-4a.5.5 0 0 0-.7 0Z"
                      />
                    </svg>
                  </button>
                </span>
                <span
                  class="browser-nav-tooltip-wrap"
                  @mouseenter="showProjectSideButtonTooltip($event, '刷新')"
                  @mouseleave="hideProjectSideButtonTooltip"
                >
                  <button
                    type="button"
                    class="browser-nav-btn"
                    :aria-label="panel.tab.loading ? '停止加载' : '刷新'"
                    @focus="showProjectSideButtonTooltip($event, '刷新')"
                    @blur="hideProjectSideButtonTooltip"
                    @click="
                      hideProjectSideButtonTooltip();
                      reloadBrowserTab(panel.tab);
                    "
                  >
                    <svg
                      v-if="panel.tab.loading"
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                    >
                      <path fill="currentColor" d="M5 5h6v6H5V5Z" />
                    </svg>
                    <svg v-else viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M13.65 3.15a.5.5 0 0 1 .5.5v3.1a.5.5 0 0 1-.5.5h-3.1a.5.5 0 0 1-.35-.85l1.18-1.18a4.15 4.15 0 1 0 .4 5.04.5.5 0 1 1 .84.54 5.15 5.15 0 1 1-.52-6.3l1.2-1.2a.5.5 0 0 1 .35-.15Z"
                      />
                    </svg>
                  </button>
                </span>
                <div
                  class="browser-aspect-wrap"
                  @mouseenter="
                    showProjectSideButtonTooltip($event, '调整窗口比例')
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                >
                  <button
                    type="button"
                    class="browser-nav-btn browser-aspect-btn"
                    :class="{
                      active: browserAspectMenuOpenTabId === panel.tab.id,
                    }"
                    :title="`页面比例：${browserAspectRatioLabel(panel.tab)}`"
                    aria-label="页面比例"
                    :aria-expanded="browserAspectMenuOpenTabId === panel.tab.id"
                    @focus="
                      showProjectSideButtonTooltip($event, '调整窗口比例')
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click.stop="
                      hideProjectSideButtonTooltip();
                      toggleBrowserAspectMenu(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M2.5 3A1.5 1.5 0 0 1 4 1.5h8A1.5 1.5 0 0 1 13.5 3v10A1.5 1.5 0 0 1 12 14.5H4A1.5 1.5 0 0 1 2.5 13V3Zm1 .8v8.4c0 .44.36.8.8.8h7.4c.44 0 .8-.36.8-.8V3.8c0-.44-.36-.8-.8-.8H4.3c-.44 0-.8.36-.8.8Zm1.35 1.3h6.3v1.1h-6.3V5.1Zm0 2.35h3.1v1.1h-3.1v-1.1Zm4.05 0h2.25v3.45H8.9V7.45Zm-4.05 2.35h3.1v1.1h-3.1V9.8Z"
                      />
                    </svg>
                  </button>
                  <div
                    v-if="browserAspectMenuOpenTabId === panel.tab.id"
                    class="browser-aspect-menu"
                    @click.stop
                  >
                    <button
                      v-for="option in BROWSER_ASPECT_RATIO_OPTIONS"
                      :key="option.id"
                      type="button"
                      class="browser-aspect-menu-item"
                      :class="{
                        active:
                          browserAspectRatioOption(panel.tab.browserAspectRatio)
                            .id === option.id,
                      }"
                      @click="selectBrowserAspectRatio(panel.tab, option)"
                    >
                      <span class="browser-aspect-menu-label">{{
                        option.label
                      }}</span>
                      <span class="browser-aspect-menu-meta">{{
                        option.id === "auto"
                          ? "满宽"
                          : `${option.group} · ${option.width}:${option.height}`
                      }}</span>
                    </button>
                  </div>
                </div>
                <input
                  v-model="panel.tab.urlDraft"
                  type="text"
                  spellcheck="false"
                  autocomplete="off"
                  :placeholder="t('agent.browserAddressPlaceholder')"
                />
                <div
                  class="browser-more-wrap"
                  @mouseenter="
                    showProjectSideButtonTooltip($event, t('agent.browserMore'))
                  "
                  @mouseleave="hideProjectSideButtonTooltip"
                >
                  <button
                    type="button"
                    class="browser-nav-btn browser-more-btn"
                    :class="{
                      active: browserMoreMenuOpenTabId === panel.tab.id,
                    }"
                    :aria-label="t('agent.browserMore')"
                    :aria-expanded="browserMoreMenuOpenTabId === panel.tab.id"
                    @focus="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.browserMore'),
                      )
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click.stop="
                      hideProjectSideButtonTooltip();
                      toggleBrowserMoreMenu(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M3.5 8a1.25 1.25 0 1 1 2.5 0 1.25 1.25 0 0 1-2.5 0Zm3.25 0a1.25 1.25 0 1 1 2.5 0 1.25 1.25 0 0 1-2.5 0ZM10 8a1.25 1.25 0 1 1 2.5 0A1.25 1.25 0 0 1 10 8Z"
                      />
                    </svg>
                  </button>
                  <div
                    v-if="browserMoreMenuOpenTabId === panel.tab.id"
                    class="browser-more-menu"
                    @click.stop
                  >
                    <button
                      type="button"
                      class="browser-more-menu-item"
                      @click="openBrowserTabExternal(panel.tab)"
                    >
                      <span class="browser-more-menu-icon" aria-hidden="true">
                        <svg viewBox="0 0 16 16">
                          <path
                            fill="currentColor"
                            d="M9.5 2.5a.5.5 0 0 1 0-1h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-1 0V3.2L7.85 8.35a.5.5 0 1 1-.7-.7L12.3 2.5H9.5ZM3.5 3A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V9a.5.5 0 0 0-1 0v3.5a.5.5 0 0 1-.5.5h-8a.5.5 0 0 1-.5-.5v-8a.5.5 0 0 1 .5-.5H7a.5.5 0 0 0 0-1H3.5Z"
                          />
                        </svg>
                      </span>
                      <span>{{ t("agent.browserOpenExternal") }}</span>
                    </button>
                  </div>
                </div>
              </form>
              <div
                class="browser-webview-wrap"
                :style="browserWebviewWrapStyle(panel.tab)"
              >
                <div
                  v-if="activeWebviewControlTabId === panel.tab.id"
                  class="browser-webview-control-indicator"
                  aria-live="polite"
                  aria-label="AI 正在控制此浏览器"
                  title="AI 正在模拟人类操作"
                >
                  <span class="browser-webview-control-arrow" aria-hidden="true"
                    >→</span
                  >
                  <span class="browser-webview-control-text">AI 控制中</span>
                </div>
                <webview
                  :ref="(el: unknown) => setBrowserWebviewRef(panel.tab.id, el)"
                  class="browser-webview"
                  :src="
                    panel.tab.webviewSrc ||
                    panel.tab.url ||
                    'https://www.baidu.com'
                  "
                  partition="persist:8-forge-ai-browser"
                  allowpopups
                  webpreferences="contextIsolation=yes, nodeIntegration=no, sandbox=yes"
                  @did-start-loading="handleBrowserDidStartLoading(panel.tab)"
                  @did-stop-loading="handleBrowserDidStopLoading(panel.tab)"
                  @did-fail-load="handleBrowserDidFailLoad(panel.tab, $event)"
                  @did-navigate="handleBrowserNavigate(panel.tab, $event)"
                  @did-navigate-in-page="
                    handleBrowserNavigate(panel.tab, $event)
                  "
                  @page-title-updated="
                    handleBrowserTitleUpdated(panel.tab, $event)
                  "
                  @context-menu="showBrowserContextMenu(panel.tab, $event)"
                  @before-input-event="
                    (
                      event: Event,
                      input?: {
                        key?: string;
                        meta?: boolean;
                        control?: boolean;
                      },
                    ) => handleBrowserBeforeInput(panel.tab, event, input)
                  "
                  @new-window="handleBrowserNewWindow"
                  @blur="hideBrowserContextMenu"
                  @console-message="
                    handleBrowserConsoleMessage(panel.tab, $event)
                  "
                  @dom-ready="handleBrowserDomReady(panel.tab)"
                />
              </div>
            </section>

            <template v-if="!isCliAgentMode">
              <section
                v-for="panel in mountedProjectSideChatPanels"
                v-show="isProjectSideChatPanelActive(panel)"
                :key="`${panel.sessionId}:${panel.tab.id}`"
                :ref="(el) => setSideChatPanelRef(panel.tab.id, el)"
                class="project-side-tab-panel side-chat-tab-panel"
                @pointerdown="activateGlobalSearchTarget('side')"
                @mousedown="activateGlobalSearchTarget('side')"
                @focusin="setPreferredGlobalSearchTarget('side')"
              >
                <header class="side-chat-placeholder-head">
                  <span class="side-chat-placeholder-label">{{
                    t("agent.projectSideTabSideChat")
                  }}</span>
                  <h3>{{ projectSideChatDisplayTitle(panel.tab) }}</h3>
                  <button
                    v-if="panel.tab.sessionId"
                    type="button"
                    class="side-chat-refresh-btn"
                    aria-label="刷新子会话"
                    :disabled="sideChatDraft(panel.tab.id).pending"
                    :title="
                      sideChatDraft(panel.tab.id).pending
                        ? t('agent.sessionGenerating')
                        : '刷新子会话'
                    "
                    @click="refreshProjectSideChildSession(panel.tab)"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M13.65 3.15a.5.5 0 0 1 .5.5v3.1a.5.5 0 0 1-.5.5h-3.1a.5.5 0 0 1-.35-.85l1.18-1.18a4.15 4.15 0 1 0 .4 5.04.5.5 0 1 1 .84.54 5.15 5.15 0 1 1-.52-6.3l1.2-1.2a.5.5 0 0 1 .35-.15Z"
                      />
                    </svg>
                  </button>
                  <button
                    v-if="panel.tab.sessionId"
                    type="button"
                    class="side-chat-archive-btn"
                    :aria-label="t('agent.archiveSession')"
                    :disabled="isChildSessionArchiveDisabled(panel.tab)"
                    :title="
                      childSessionArchiveTooltip(panel.tab) ||
                      t('agent.archiveSession')
                    "
                    @click="archiveActiveChildSession"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                      <path
                        d="M3 2.5h10l1 2.6v7.4A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5V5.1l1-2.6Z"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M2.5 5.1h11M6 8h4"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linecap="round"
                      />
                    </svg>
                    <span>{{ t("agent.archive") }}</span>
                  </button>
                  <!--
                    子会话的「沉淀技术文档」：沉淀对象是本子会话（不是主会话）。
                    与主会话入口共用同一个弹窗与主进程接口，只把目标会话换成子会话 id。
                  -->
                  <button
                    v-if="panel.tab.sessionId"
                    type="button"
                    class="side-chat-tech-doc-btn"
                    :aria-label="t('agent.techDocTooltip')"
                    @mouseenter="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.techDocTooltip'),
                      )
                    "
                    @mouseleave="hideProjectSideButtonTooltip"
                    @focus="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.techDocTooltip'),
                      )
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click="
                      hideProjectSideButtonTooltip();
                      openChildTechnicalDocModal(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                      <path
                        d="M8.6 1.9H4.4A1.4 1.4 0 0 0 3 3.3v9.4a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V6.2L8.6 1.9Z"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M8.4 2.2v3.6h3.7"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M5.7 11.4v-2.6m0 0 1.5-1.5-1.5-1.5m0 3h3.4"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                </header>
                <div
                  :ref="(el) => setSideChatMessagesRef(panel.tab.id, el)"
                  class="side-chat-messages"
                  @scroll="handleSideChatMessagesScroll(panel.tab.id)"
                >
                  <div
                    :ref="
                      (el) => setSideMessagesSearchRootRef(panel.tab.id, el)
                    "
                    class="chat-search-root"
                  >
                    <ChatMessageList
                      class="side-chat-message-list"
                      :messages="
                        sideChatDraft(panel.tab.id).session?.messages ?? []
                      "
                      :is-pending="sideChatDraft(panel.tab.id).pending"
                      :empty-text="t('agent.projectSideChatHint')"
                      :pending-process-blocks="
                        sideChatProcessBlocks(panel.tab.id)
                      "
                      :pending-live-content="sideChatLiveContent(panel.tab.id)"
                      :pending-model-round="sideChatModelRound(panel.tab.id)"
                      :pending-model-round-max="
                        sideChatModelRoundMax(panel.tab.id)
                      "
                      :pending-started-at="
                        sideChatDraft(panel.tab.id).pendingStartedAt
                      "
                      :pending-supplemented="
                        sideChatDraft(panel.tab.id).pendingSupplemented
                      "
                      :pending-finishing="
                        sideChatDraft(panel.tab.id).pendingFinishing
                      "
                      :request-turn-supplement="
                        (text, images) =>
                          requestSideChatTurnSupplement(panel.tab.id, text, images)
                      "
                      :request-turn-finish="
                        () => requestSideChatTurnFinish(panel.tab.id)
                      "
                      :pending-file-changes="
                        sideChatPendingFileChanges(panel.tab.id)
                      "
                      :project-root="panel.rootPath"
                      :project-id="contextProject?.id ?? ''"
                      :editable-message-id="
                        editableSideChatMessageId(panel.tab.id)
                      "
                      :show-delete-message="
                        Boolean(panel.tab.sessionId) &&
                        !sideChatDraft(panel.tab.id).pending
                      "
                      :is-work-process-open="isWorkProcessOpen"
                      :message-copy-text="messageCopyText"
                      @update-work-process-open="setWorkProcessOpen"
                      @copy-message="copyMessage"
                      @edit-message="
                        (message) =>
                          handleEditSideChatMessage(panel.tab, message)
                      "
                      @delete-message="
                        (message) =>
                          requestDeleteSideChatMessage(panel.tab, message)
                      "
                      @open-search-settings="openSearchSettings"
                      @open-file="openFileAttachment"
                      @text-selection="
                        (payload) => handleChatTextSelection('side', payload)
                      "
                      @clear-text-selection="clearChatTextSelection"
                      @continue-ask="(text) => continueSideChat(panel.tab, text)"
                      @select-follow-up="continueSideChat(panel.tab, $event)"
                    />
                  </div>
                </div>
                <div
                  v-if="sideChatDraft(panel.tab.id).error"
                  class="error-bar side-chat-error"
                >
                  {{
                    t("common.error", {
                      message: sideChatDraft(panel.tab.id).error,
                    })
                  }}
                </div>
                <div
                  class="composer-resizer side-chat-composer-resizer"
                  role="separator"
                  aria-orientation="horizontal"
                  :aria-valuenow="sideChatDraft(panel.tab.id).composerHeight"
                  @mousedown="startSideChatComposerResize($event, panel.tab.id)"
                />
                <div
                  class="composer-wrap side-chat-composer-wrap"
                  :style="{
                    height: `${sideChatDraft(panel.tab.id).composerHeight}px`,
                  }"
                >
                  <ChatComposer
                    v-model="sideChatDraft(panel.tab.id).input"
                    :pending-attachments="
                      sideChatDraft(panel.tab.id).pendingAttachments
                    "
                    :config="config"
                    :active-model="activeModel"
                    :token-usage="sideChatTokenUsageTotal(panel.tab.id)"
                    :current-round-token-usage="
                      sideChatCurrentRoundTokenUsage(panel.tab.id)
                    "
                    :context-token-usage="sideChatTokenUsage(panel.tab.id)"
                    :context-content-length="
                      sideChatContentLength(panel.tab.id)
                    "
                    :is-pending="sideChatDraft(panel.tab.id).pending"
                    :can-send="
                      Boolean(
                        sideChatDraft(panel.tab.id).input.trim() ||
                        sideChatDraft(panel.tab.id).pendingAttachments.length,
                      )
                    "
                    :hide-model-picker="true"
                    :enable-slash-commands="true"
                    :git-branches="gitCommitBranches"
                    :local-git-branches="gitCommitLocalBranches"
                    :current-git-branch="gitCommitCurrentBranch"
                    :project-root-path="panel.rootPath"
                    :project-id="contextProject?.id ?? ''"
                    :project-name="contextProject?.name ?? ''"
                    :common-prompts="contextProject?.commonPrompts ?? []"
                    :slash-skills="slashSkills"
                    :slash-mcp-servers="slashMcpServers"
                    :slash-workspace-root="panel.rootPath"
                    :attachment-preview-src="attachmentPreviewSrc"
                    @height-change="
                      (height) =>
                        handleSideChatComposerHeightChange(panel.tab.id, height)
                    "
                    @trust-depth-change="handleTrustDepthChange"
                    @git-commit-command="handleGitCommitCommand"
                    @generate-git-commit-message="
                      handleGenerateGitCommitMessage
                    "
                    @load-git-branches="handleLoadGitBranches"
                    @common-prompts-changed="applyUpdatedProject"
                    @send="(chips) => handleSendSideChat(panel.tab, chips)"
                    @slash-file-picked="
                      (item) => addSlashFileToSideChat(panel.tab.id, item)
                    "
                    @stop="stopSideChatMessage(panel.tab.id)"
                    @files-selected="
                      (event) =>
                        handleSideChatFilesSelected(panel.tab.id, event)
                    "
                    @remove-attachment="
                      (id) => removeSideChatAttachment(panel.tab.id, id)
                    "
                    @open-image="openPendingImage"
                    @open-file="openFileAttachment"
                    @paste="(event) => handleSideChatPaste(panel.tab.id, event)"
                    @keydown="
                      (event) => handleSideChatKeydown(panel.tab, event)
                    "
                    @input-blur="handleSideChatInputBlur(panel.tab.id)"
                    @compositionstart="handleCompositionStart"
                    @compositionend="handleCompositionEnd"
                  />
                </div>
              </section>
            </template>
            <template v-else>
              <section
                v-for="panel in mountedProjectSideChatPanels"
                v-show="isProjectSideChatPanelActive(panel)"
                :key="`${panel.sessionId}:${panel.tab.id}`"
                :ref="(el) => setSideChatPanelRef(panel.tab.id, el)"
                class="project-side-tab-panel side-chat-tab-panel side-cli-panel"
                @pointerdown="activateGlobalSearchTarget('side')"
                @mousedown="activateGlobalSearchTarget('side')"
                @focusin="setPreferredGlobalSearchTarget('side')"
              >
                <header class="side-chat-placeholder-head">
                  <span class="side-chat-placeholder-label">{{
                    t("agent.projectSideTabSideChat")
                  }}</span>
                  <h3>{{ projectSideChatDisplayTitle(panel.tab) }}</h3>
                  <button
                    v-if="panel.tab.sessionId"
                    type="button"
                    class="side-chat-archive-btn"
                    :aria-label="t('agent.archiveSession')"
                    :disabled="isChildSessionArchiveDisabled(panel.tab)"
                    :title="
                      childSessionArchiveTooltip(panel.tab) ||
                      t('agent.archiveSession')
                    "
                    @click="archiveActiveChildSession"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                      <path
                        d="M3 2.5h10l1 2.6v7.4A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5V5.1l1-2.6Z"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M2.5 5.1h11M6 8h4"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linecap="round"
                      />
                    </svg>
                    <span>{{ t("agent.archive") }}</span>
                  </button>
                  <button
                    v-if="panel.tab.sessionId"
                    type="button"
                    class="side-chat-tech-doc-btn"
                    :aria-label="t('agent.techDocTooltip')"
                    @mouseenter="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.techDocTooltip'),
                      )
                    "
                    @mouseleave="hideProjectSideButtonTooltip"
                    @focus="
                      showProjectSideButtonTooltip(
                        $event,
                        t('agent.techDocTooltip'),
                      )
                    "
                    @blur="hideProjectSideButtonTooltip"
                    @click="
                      hideProjectSideButtonTooltip();
                      openChildTechnicalDocModal(panel.tab);
                    "
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                      <path
                        d="M8.6 1.9H4.4A1.4 1.4 0 0 0 3 3.3v9.4a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V6.2L8.6 1.9Z"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M8.4 2.2v3.6h3.7"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linejoin="round"
                      />
                      <path
                        d="M5.7 11.4v-2.6m0 0 1.5-1.5-1.5-1.5m0 3h3.4"
                        stroke="currentColor"
                        stroke-width="1.2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </button>
                </header>
                <CliAgentPanel
                  :ref="(el) => setSideCliPanelRef(panel.tab.id, el)"
                  :root-path="panel.rootPath || contextProject?.rootPath || ''"
                  :mode="coreAgent"
                  :cache-key="panel.tab.id"
                  :project-id="contextProject?.id ?? ''"
                  @history="openCliHistoryViewer"
                />
                <div
                  v-if="sideChatDraft(panel.tab.id).error"
                  class="error-bar side-chat-error"
                >
                  {{
                    t("common.error", {
                      message: sideChatDraft(panel.tab.id).error,
                    })
                  }}
                </div>
                <div
                  class="composer-resizer side-chat-composer-resizer"
                  role="separator"
                  aria-orientation="horizontal"
                  :aria-valuenow="sideCliDraft(panel.tab.id).composerHeight"
                  @mousedown="startSideChatComposerResize($event, panel.tab.id)"
                />
                <div
                  class="composer-wrap side-chat-composer-wrap"
                  :style="{
                    height: `${sideCliDraft(panel.tab.id).composerHeight}px`,
                  }"
                >
                  <ChatComposer
                    v-model="sideCliDraft(panel.tab.id).input"
                    :cli-mode="true"
                    :pending-attachments="
                      sideCliDraft(panel.tab.id).pendingAttachments
                    "
                    :config="config"
                    :active-model="activeModel"
                    :token-usage="sideChatTokenUsageTotal(panel.tab.id)"
                    :current-round-token-usage="
                      sideChatCurrentRoundTokenUsage(panel.tab.id)
                    "
                    :context-token-usage="sideChatTokenUsage(panel.tab.id)"
                    :context-content-length="
                      sideChatContentLength(panel.tab.id)
                    "
                    :is-pending="sideChatDraft(panel.tab.id).pending"
                    :can-send="
                      Boolean(
                        sideCliDraft(panel.tab.id).input.trim() ||
                        sideCliDraft(panel.tab.id).pendingAttachments.length,
                      )
                    "
                    :hide-model-picker="true"
                    :enable-slash-commands="true"
                    :git-branches="gitCommitBranches"
                    :local-git-branches="gitCommitLocalBranches"
                    :current-git-branch="gitCommitCurrentBranch"
                    :project-root-path="
                      panel.rootPath || contextProject?.rootPath || ''
                    "
                    :project-id="contextProject?.id ?? ''"
                    :project-name="contextProject?.name ?? ''"
                    :common-prompts="contextProject?.commonPrompts ?? []"
                    :slash-skills="slashSkills"
                    :slash-mcp-servers="slashMcpServers"
                    :slash-workspace-root="
                      panel.rootPath || contextProject?.rootPath || ''
                    "
                    :attachment-preview-src="attachmentPreviewSrc"
                    @height-change="
                      (height) =>
                        handleSideCliComposerHeightChange(panel.tab.id, height)
                    "
                    @trust-depth-change="handleTrustDepthChange"
                    @git-commit-command="handleGitCommitCommand"
                    @generate-git-commit-message="
                      handleGenerateGitCommitMessage
                    "
                    @load-git-branches="handleLoadGitBranches"
                    @common-prompts-changed="applyUpdatedProject"
                    @send="(chips) => handleSideCliSend(panel.tab.id, chips)"
                    @slash-file-picked="
                      (item) => addCliSlashFileToSideChat(panel.tab.id, item)
                    "
                    @files-selected="
                      (event) => handleSideCliFilesSelected(panel.tab.id, event)
                    "
                    @remove-attachment="
                      (id) => removeSideCliAttachment(panel.tab.id, id)
                    "
                    @open-image="openPendingImage"
                    @open-file="openFileAttachment"
                    @paste="(event) => handleSideCliPaste(panel.tab.id, event)"
                    @keydown="
                      (event) => handleSideCliKeydown(panel.tab.id, event)
                    "
                    @compositionstart="handleCompositionStart"
                    @compositionend="handleCompositionEnd"
                  />
                </div>
              </section>
            </template>
          </div>
        </aside>
      </div>
    </section>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="codegraphInitDialogOpen"
          class="codegraph-init-dialog-overlay"
          @mousedown.self="closeCodegraphInitDialog"
          @keydown="handleCodegraphInitDialogKeydown"
        >
          <section
            class="codegraph-init-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codegraph-init-dialog-title"
          >
            <header class="codegraph-init-dialog-header">
              <h2 id="codegraph-init-dialog-title">请先初始化知识图谱</h2>
            </header>
            <div class="codegraph-init-dialog-body">
              <p class="codegraph-init-message">
                当前项目尚未初始化完整的双知识图谱，请在项目内初始化知识图谱。点击右上角的知识图谱按钮，可以了解知识图谱的意义并完成初始化。
              </p>
              <button
                type="button"
                class="codegraph-init-learn-more"
                :disabled="codegraphInitBusy"
                @click="openCodegraphFromInitDialog"
              >
                打开右上角知识图谱按钮
              </button>
              <p class="codegraph-init-path">{{ codegraphInitRootPath }}</p>
              <p v-if="codegraphInitError" class="edit-error">
                {{ codegraphInitError }}
              </p>
            </div>
            <footer class="codegraph-init-dialog-footer">
              <button
                type="button"
                class="codegraph-init-never-remind"
                :disabled="codegraphInitBusy"
                @click="disableCodegraphInitReminder"
              >
                不再提醒
              </button>
              <div class="codegraph-init-dialog-actions">
                <button
                  type="button"
                  class="edit-dialog-btn"
                  @click="cancelCodegraphInit"
                >
                  {{ codegraphInitBusy ? "取消任务" : "取消" }}
                </button>
                <button
                  type="button"
                  class="edit-dialog-btn primary"
                  :disabled="codegraphInitBusy"
                  @click="initializeCodegraphFromDialog"
                >
                  {{
                    codegraphInitBusy ? "初始化知识图谱中..." : "初始化知识图谱"
                  }}
                </button>
              </div>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="worktreeDialogOpen"
          class="worktree-dialog-overlay"
          tabindex="-1"
          @mousedown.self="closeWorktreeDialog"
          @keydown="handleWorktreeDialogKeydown"
        >
          <section
            class="worktree-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="创建工作树并保存为项目"
          >
            <header class="worktree-dialog-head">
              <div>
                <h2>创建工作树并保存为项目</h2>
                <p>
                  从 HEAD 创建新的 Git
                  工作树，将其添加为项目，并保留到你将其移除为止。
                </p>
              </div>
              <button
                type="button"
                :disabled="worktreeCreating"
                aria-label="关闭"
                @click="closeWorktreeDialog"
              >
                ×
              </button>
            </header>
            <div class="worktree-dialog-body">
              <label class="worktree-field">
                <span>项目名称</span>
                <input
                  v-model="worktreeProjectName"
                  type="text"
                  placeholder="项目名称"
                  autofocus
                  :disabled="worktreeCreating"
                  @keydown.enter.prevent="confirmCreateWorktreeProject"
                />
              </label>
              <p v-if="worktreeProjectsRoot" class="worktree-path-hint">
                将创建到：{{ worktreeProjectsRoot }}/{{
                  worktreeProjectName || "项目名称"
                }}
              </p>
              <p v-if="worktreeCreateError" class="worktree-error">
                {{ worktreeCreateError }}
              </p>
            </div>
            <footer class="worktree-dialog-actions">
              <button
                type="button"
                :disabled="worktreeCreating"
                @click="closeWorktreeDialog"
              >
                取消
              </button>
              <button
                type="button"
                class="worktree-dialog-primary"
                :disabled="worktreeCreating || !worktreeProjectName.trim()"
                @click="confirmCreateWorktreeProject"
              >
                {{ worktreeCreating ? "创建中..." : "创建" }}
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="pendingProjectSwitch"
          class="code-review-switch-confirm-overlay"
          @mousedown.self="cancelProjectSwitch"
        >
          <section
            class="code-review-switch-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="code-review-switch-confirm-title"
          >
            <button
              type="button"
              class="code-review-switch-confirm-close"
              aria-label="关闭"
              @click="cancelProjectSwitch"
            >
              ×
            </button>
            <div class="code-review-switch-confirm-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M12 2.6 22 20.4H2L12 2.6Zm0 3.4L4.6 18.6h14.8L12 6Zm-.95 3.9h1.9v5.2h-1.9V9.9Zm0 6.4h1.9v1.9h-1.9v-1.9Z"
                />
              </svg>
            </div>
            <p class="code-review-switch-confirm-eyebrow">智能 CR 进行中</p>
            <h3 id="code-review-switch-confirm-title">
              切换项目会丢失当前 CR 内容
            </h3>
            <p class="code-review-switch-confirm-desc">
              当前智能CR正在进行中，切换项目可能会丢失CR内容，是否继续？
            </p>
            <footer class="code-review-switch-confirm-actions">
              <button
                type="button"
                class="code-review-switch-confirm-secondary"
                @click="cancelProjectSwitch"
              >
                取消
              </button>
              <button
                type="button"
                class="code-review-switch-confirm-primary"
                @click="confirmProjectSwitch"
              >
                继续切换
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <AgentConfirmModals
      :show-add-project="showAddProject"
      v-model:new-project-name="newProjectName"
      v-model:new-project-root="newProjectRoot"
      v-model:new-clone-url="newCloneUrl"
      v-model:new-clone-target-dir="newCloneTargetDir"
      v-model:new-clone-target-path="newCloneTargetPath"
      :clone-target-conflict="cloneTargetConflict"
      v-model:add-project-tab="addProjectTab"
      :add-project-busy="addProjectBusy"
      :add-project-error="addProjectError"
      :pending-delete-project-id="pendingDeleteProjectId"
      :pending-delete-project-name="pendingDeleteProjectName"
      :pending-delete-session-id="pendingDeleteSessionId"
      :pending-delete-session-title="pendingDeleteSessionTitle"
      :pending-clear-session-history="pendingClearSessionHistory"
      :pending-delete-message-id="pendingDeleteMessage?.messageId ?? null"
      :pending-delete-message-role="pendingDeleteMessage?.role ?? ''"
      :pending-delete-project-side-tab-id="pendingDeleteProjectSideTabId"
      :pending-delete-project-side-tab-title="pendingDeleteProjectSideTabTitle"
      :pending-delete-project-side-tabs-count="
        pendingDeleteProjectSideTabs?.ids.length ?? 0
      "
      :pending-delete-project-side-tabs-skipped-count="
        pendingDeleteProjectSideTabs?.skippedCount ?? 0
      "
      @cancel-add-project="cancelAddProject"
      @confirm-add-project="confirmAddProject"
      @confirm-clone-project="confirmCloneProject"
      @pick-folder="pickProjectFolder"
      @pick-clone-target="pickCloneTargetDir"
      @pick-clone-target-path="pickCloneTargetPath"
      @cancel-delete-project="cancelDeleteProject"
      @confirm-delete-project="confirmDeleteProject"
      @cancel-delete-session="cancelDeleteSession"
      @confirm-delete-session="confirmDeleteSession"
      @cancel-clear-session-history="cancelClearSessionHistory"
      @confirm-clear-session-history="confirmClearSessionHistory"
      @cancel-delete-message="cancelDeleteCurrentSessionMessage"
      @confirm-delete-message="confirmDeleteCurrentSessionMessage"
      @cancel-delete-project-side-tab="cancelDeleteProjectSideTab"
      @confirm-delete-project-side-tab="confirmDeleteProjectSideTab"
      @cancel-delete-project-side-tabs="cancelDeleteProjectSideTabs"
      @confirm-delete-project-side-tabs="confirmDeleteProjectSideTabs"
    />

    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="pendingDeleteArchivedSession"
          class="archived-delete-confirm-overlay"
          @mousedown.self="cancelDeleteArchivedSession"
        >
          <section
            class="archived-delete-confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="archived-delete-confirm-title"
          >
            <button
              type="button"
              class="archived-delete-confirm-close"
              aria-label="关闭"
              @click="cancelDeleteArchivedSession"
            >
              ×
            </button>
            <div class="archived-delete-confirm-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M7 3.5A2.5 2.5 0 0 1 9.5 1h5A2.5 2.5 0 0 1 17 3.5V4h3a1 1 0 1 1 0 2h-1.08l-.76 12.08A3.2 3.2 0 0 1 14.97 21H9.03a3.2 3.2 0 0 1-3.19-2.92L5.08 6H4a1 1 0 1 1 0-2h3v-.5ZM9 4h6v-.5a.5.5 0 0 0-.5-.5h-5a.5.5 0 0 0-.5.5V4Zm-1.92 2 .75 11.95A1.2 1.2 0 0 0 9.03 19h5.94a1.2 1.2 0 0 0 1.2-1.05L16.92 6H7.08ZM10 8.5a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Zm4 0a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Z"
                />
              </svg>
            </div>
            <p class="archived-delete-confirm-eyebrow">删除归档会话</p>
            <h3 id="archived-delete-confirm-title">
              确认删除「{{ pendingDeleteArchivedSessionTitle }}」吗？
            </h3>
            <p class="archived-delete-confirm-desc">
              删除后将永久移除这条归档会话及其内容，此操作无法撤销。
            </p>
            <div class="archived-delete-confirm-meta">
              <span>{{
                archivedSessionTypeLabel(pendingDeleteArchivedSession)
              }}</span>
              <span>·</span>
              <span>{{
                t("agent.messages", {
                  count: pendingDeleteArchivedSession.messageCount,
                })
              }}</span>
            </div>
            <footer class="archived-delete-confirm-actions">
              <button
                type="button"
                class="archived-delete-confirm-secondary"
                @click="cancelDeleteArchivedSession"
              >
                取消
              </button>
              <button
                type="button"
                class="archived-delete-confirm-primary"
                @click="confirmDeleteArchivedSession"
              >
                确认删除
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>

    <AgentSettingsModal
      v-model:show="showSettings"
      v-model:settings-section="settingsSection"
      v-model:editing-model-id="editingModelId"
      :settings-draft="settingsDraft"
      :settings-error="settingsError"
      :settings-success="settingsSuccess"
      :saving-config="savingConfig"
      :current-conversation-busy="isCurrentConversationBusy"
      @save="handleSaveConfig"
      @open-session="openSessionFromHistory"
      @cache-cleared="handleCacheCleared"
    />
    <Transition name="modal-fade">
      <div v-if="pendingApproval" class="modal-overlay approval-overlay">
        <div class="modal approval-modal" @click.stop>
          <h2>{{ t("agent.approvalTitle") }}</h2>
          <p v-if="pendingApprovalCount > 1" class="approval-queue-hint">
            {{
              t("agent.approvalQueuedHint", { count: pendingApprovalCount - 1 })
            }}
          </p>
          <p class="approval-message">
            {{ t("agent.approvalMessage", { tool: pendingApproval.toolName }) }}
          </p>
          <pre class="approval-input">{{ pendingApproval.toolInput }}</pre>
          <div class="modal-actions">
            <button type="button" @click="resolvePendingApproval(false)">
              {{ t("agent.approvalDeny") }}
            </button>
            <button
              type="button"
              class="btn-primary approval-allow-btn"
              @click="resolvePendingApproval(true)"
            >
              {{ t("agent.approvalAllow") }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
    <CodeReviewModal
      ref="codeReviewModalRef"
      :open="codeReviewModalOpen"
      :project-id="contextProject?.id ?? ''"
      :project-name="contextProject?.name ?? ''"
      :root-path="contextProject?.rootPath ?? ''"
      @close="closeCodeReviewModal"
      @add-to-main-chat="addCodeReviewToMainChat"
      @review-executing-changed="handleCodeReviewExecutingChanged"
    />
    <CodeReviewResultPreviewModal
      :attachment="codeReviewResultPreviewAttachment"
      @close="closeCodeReviewResultPreview"
    />
    <ProjectSkillsModal
      :open="showProjectSkills"
      :project="projectSkillsProject"
      @close="closeProjectSkills"
      @saved="handleProjectSkillsSaved"
    />
    <PluginMarketModal
      :open="showPluginMarket"
      @close="closePluginMarket"
      @changed="handlePluginMarketChanged"
    />
    <ProjectPresetTasksModal
      :open="showProjectPresetTasks"
      :project="projectPresetTasksProject"
      :direct-run-mode="projectPresetTasksDirectRunMode"
      :edit-task-id="projectPresetTasksEditTaskId"
      @close="closeProjectPresetTasks"
      @changed="handleProjectPresetTasksChanged"
      @open-session="openPresetTaskSession"
      @run-ai-task="runPresetAiTask"
    />
    <Transition name="modal-fade">
      <div
        v-if="showArchivedSessions"
        class="modal-overlay archived-sessions-overlay"
        @mousedown.self="showArchivedSessions = false"
      >
        <section
          class="archived-sessions-modal"
          role="dialog"
          aria-modal="true"
        >
          <header class="archived-sessions-head">
            <div class="archived-head-title">
              <p>{{ t("agent.archivedSessions") }}</p>
              <h2>
                {{
                  projects.find((project) => project.id === activeProjectId)
                    ?.name ?? ""
                }}
              </h2>
            </div>
            <div class="archived-search">
              <span class="archived-search-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16">
                  <path
                    fill="currentColor"
                    d="M7.25 1.5a5.75 5.75 0 0 1 4.54 9.28l2.59 2.59a.75.75 0 1 1-1.06 1.06l-2.59-2.59A5.75 5.75 0 1 1 7.25 1.5Zm0 1.5a4.25 4.25 0 1 0 0 8.5 4.25 4.25 0 0 0 0-8.5Z"
                  />
                </svg>
              </span>
              <input
                v-model="archivedSessionSearchKeyword"
                type="text"
                class="archived-search-input"
                :placeholder="t('agent.archivedSessionsSearchPlaceholder')"
                :aria-label="t('agent.archivedSessionsSearchPlaceholder')"
                spellcheck="false"
                autocomplete="off"
                @input="handleArchivedSessionSearchInput"
                @keydown.esc="handleArchivedSessionSearchClear()"
              />
              <button
                v-if="archivedSessionSearchKeyword"
                type="button"
                class="archived-search-clear"
                :aria-label="t('agent.archivedSessionsSearchClear')"
                @click="handleArchivedSessionSearchClear()"
              >
                ×
              </button>
              <span
                v-if="archivedSessionsLoading && archivedSessionSearchActive"
                class="archived-search-spinner"
                aria-hidden="true"
              ></span>
            </div>
            <button
              type="button"
              class="archived-close-btn"
              @click="showArchivedSessions = false"
            >
              ×
            </button>
          </header>
          <div v-if="archivedSessionsError" class="modal-error archived-error">
            {{ t("common.error", { message: archivedSessionsError }) }}
          </div>
          <div class="archived-sessions-body">
            <aside class="archived-sessions-list">
              <div class="archived-list-toolbar">
                <span
                  >{{
                    t("agent.sessionHistoryCount", {
                      count: archivedSessionItemTotal,
                    })
                  }}
                  · {{ archivedSessionGroupTotal }}
                  {{ t("agent.parentSession") }}</span
                >
                <button
                  type="button"
                  :disabled="archivedSessionsLoading"
                  @click="loadArchivedSessions()"
                >
                  {{
                    archivedSessionsLoading
                      ? t("common.loading")
                      : t("agent.modelLogsRefresh")
                  }}
                </button>
              </div>
              <div class="archived-session-groups-scroll">
                <div
                  v-for="group in archivedSessionGroups"
                  :key="group.id"
                  class="archived-session-group"
                  :class="{ open: archivedGroupIsOpen(group.id) }"
                >
                  <button
                    type="button"
                    class="archived-group-head"
                    :aria-expanded="archivedGroupIsOpen(group.id)"
                    @click="toggleArchivedGroup(group.id)"
                  >
                    <span class="archived-group-chevron" aria-hidden="true"
                      >›</span
                    >
                    <span class="archived-group-title">{{
                      translateSessionTitle(i18n, group.title)
                    }}</span>
                    <span class="archived-group-count">
                      {{ group.children.length + (group.parent ? 1 : 0) }} /
                      {{
                        t("agent.messages", {
                          count: archivedGroupMessageCount(group),
                        })
                      }}
                    </span>
                  </button>
                  <div class="archived-group-panel">
                    <div class="archived-group-panel-inner">
                      <button
                        v-if="group.parent"
                        type="button"
                        class="archived-session-card archived-main-card"
                        :class="{
                          active:
                            archivedSessionDetail?.meta.id === group.parent.id,
                        }"
                        @click="previewArchivedSession(group.parent.id)"
                      >
                        <span class="archived-card-title">{{
                          translateSessionTitle(i18n, group.parent.title)
                        }}</span>
                        <span class="archived-card-meta">
                          {{ archivedSessionTypeLabel(group.parent) }} ·
                          {{
                            t("agent.messages", {
                              count: group.parent.messageCount,
                            })
                          }}
                        </span>
                        <span class="archived-card-time">{{
                          formatArchivedTime(group.parent.archivedAt)
                        }}</span>
                        <span
                          class="archived-card-delete"
                          role="button"
                          tabindex="0"
                          :aria-label="t('agent.deleteSession')"
                          @click="
                            requestDeleteArchivedSession(group.parent, $event)
                          "
                          @keydown.enter="
                            requestDeleteArchivedSession(group.parent, $event)
                          "
                          @keydown.space.prevent="
                            requestDeleteArchivedSession(group.parent, $event)
                          "
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path
                              fill="currentColor"
                              d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0A.5.5 0 0 1 9.5 6v5.5a.5.5 0 0 1-1 0V6A.5.5 0 0 1 9 5.5Z"
                            />
                          </svg>
                        </span>
                      </button>
                      <button
                        v-for="child in group.children"
                        :key="child.id"
                        type="button"
                        class="archived-session-card archived-child-card"
                        :class="{
                          active: archivedSessionDetail?.meta.id === child.id,
                        }"
                        @click="previewArchivedSession(child.id)"
                      >
                        <span
                          class="archived-child-branch"
                          aria-hidden="true"
                        ></span>
                        <span class="archived-card-title">{{
                          translateSessionTitle(i18n, child.title)
                        }}</span>
                        <span class="archived-card-meta">
                          {{ archivedSessionTypeLabel(child) }} ·
                          {{
                            t("agent.messages", { count: child.messageCount })
                          }}
                        </span>
                        <span class="archived-card-parent">
                          {{ t("agent.parentSession") }}：{{
                            translateSessionTitle(
                              i18n,
                              child.parentTitle ?? group.title,
                            )
                          }}
                        </span>
                        <span class="archived-card-time">{{
                          formatArchivedTime(child.archivedAt)
                        }}</span>
                        <span
                          class="archived-card-delete"
                          role="button"
                          tabindex="0"
                          :aria-label="t('agent.deleteSession')"
                          @click="requestDeleteArchivedSession(child, $event)"
                          @keydown.enter="
                            requestDeleteArchivedSession(child, $event)
                          "
                          @keydown.space.prevent="
                            requestDeleteArchivedSession(child, $event)
                          "
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path
                              fill="currentColor"
                              d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7ZM7 5.5a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5Zm2 0A.5.5 0 0 1 9.5 6v5.5a.5.5 0 0 1-1 0V6A.5.5 0 0 1 9 5.5Z"
                            />
                          </svg>
                        </span>
                      </button>
                    </div>
                  </div>
                </div>
                <p
                  v-if="!archivedSessionsLoading && !archivedSessions.length"
                  class="archived-empty"
                >
                  {{
                    archivedSessionSearchActive
                      ? t("agent.archivedSessionsSearchEmpty", {
                          keyword: archivedSessionSearchActive,
                        })
                      : t("agent.archivedSessionsEmpty")
                  }}
                </p>
              </div>
              <nav
                v-if="archivedSessionPageCount > 1"
                class="archived-pagination"
                :aria-label="t('agent.archivedSessionsPagination')"
              >
                <button
                  type="button"
                  class="archived-pagination-btn"
                  :disabled="archivedSessionPage <= 1"
                  aria-label="上一页"
                  @click="changeArchivedSessionPage(archivedSessionPage - 1)"
                >
                  ‹
                </button>
                <button
                  v-for="page in archivedSessionPageNumbers"
                  :key="page"
                  type="button"
                  class="archived-pagination-btn archived-pagination-page"
                  :class="{ active: archivedSessionPage === page }"
                  :aria-current="
                    archivedSessionPage === page ? 'page' : undefined
                  "
                  @click="changeArchivedSessionPage(page)"
                >
                  {{ page }}
                </button>
                <button
                  type="button"
                  class="archived-pagination-btn"
                  :disabled="archivedSessionPage >= archivedSessionPageCount"
                  aria-label="下一页"
                  @click="changeArchivedSessionPage(archivedSessionPage + 1)"
                >
                  ›
                </button>
              </nav>
            </aside>
            <section class="archived-session-preview">
              <div
                v-if="archivedSessionDetailLoading"
                class="archived-preview-empty"
              >
                {{ t("common.loading") }}
              </div>
              <div
                v-else-if="archivedRestoreIsActive"
                class="archived-restore-status"
                aria-live="polite"
              >
                <div class="archived-restore-status-icon" aria-hidden="true">
                  <span
                    v-if="archivedRestoreIsRestoring"
                    class="archived-restore-status-spinner"
                  ></span>
                  <span v-else class="archived-restore-status-check">✓</span>
                </div>
                <p>
                  {{
                    archivedRestoreIsRestoring
                      ? "正在恢复归档会话"
                      : "会话已恢复"
                  }}
                </p>
                <h3>{{ archivedRestoreTitle }}</h3>
                <span
                  v-if="archivedRestoreIsRestoring"
                  class="archived-restore-status-hint"
                  >正在整理会话状态，请稍候…</span
                >
                <span
                  v-else-if="archivedRestoreNextTitle"
                  class="archived-restore-status-hint"
                  >即将查看下一个归档历史：{{ archivedRestoreNextTitle }}</span
                >
                <span v-else class="archived-restore-status-hint"
                  >当前页面已经没有更多归档历史</span
                >
              </div>
              <template v-else-if="archivedSessionDetail">
                <header class="archived-preview-head">
                  <div>
                    <p>
                      {{ archivedSessionTypeLabel(archivedSessionDetail.meta) }}
                    </p>
                    <h3>
                      {{
                        translateSessionTitle(
                          i18n,
                          archivedSessionDetail.meta.title,
                        )
                      }}
                    </h3>
                  </div>
                  <button
                    type="button"
                    class="archived-restore-btn"
                    :disabled="
                      isArchivedChildRestoreDisabled(
                        archivedSessionDetail.meta,
                      ) || archivedRestoreIsActive
                    "
                    :aria-disabled="
                      isArchivedChildRestoreDisabled(
                        archivedSessionDetail.meta,
                      ) || archivedRestoreIsActive
                    "
                    @click="
                      restoreArchivedSession(archivedSessionDetail.meta.id)
                    "
                  >
                    <span
                      v-if="
                        archivedRestoreMatchesSelected &&
                        archivedRestoreIsRestoring
                      "
                      class="archived-restore-spinner"
                      aria-hidden="true"
                    ></span>
                    <span
                      v-if="
                        archivedRestoreMatchesSelected &&
                        archivedRestoreIsCompleted
                      "
                    >
                      已恢复
                    </span>
                    <span
                      v-else-if="
                        archivedRestoreMatchesSelected &&
                        archivedRestoreIsRestoring
                      "
                    >
                      恢复中…
                    </span>
                    <span v-else>{{ t("agent.restoreSession") }}</span>
                  </button>
                </header>
                <div class="archived-preview-messages">
                  <article
                    v-for="message in archivedSessionDetail.messages"
                    :key="message.id"
                    class="archived-preview-message"
                    :class="message.role"
                  >
                    <header>
                      <strong>{{ message.role }}</strong>
                      <time>{{ formatArchivedTime(message.createdAt) }}</time>
                    </header>
                    <MessageAttachments
                      v-if="message.attachments?.length"
                      class="archived-message-attachments"
                      :attachments="message.attachments"
                      @open-file="openFileAttachment"
                      @open-code-review="openCodeReviewResultPreview"
                    />
                    <div
                      v-if="message.role === 'user' && message.content"
                      class="message-content archived-message-content-plain"
                    >
                      {{ message.content }}
                    </div>
                    <MessageContent
                      v-else-if="message.content"
                      class="message-content"
                      :content="message.content"
                    />
                    <p
                      v-else-if="!message.attachments?.length"
                      class="archived-message-empty"
                    >
                      {{ t("agent.sessionHistoryNoContent") }}
                    </p>
                  </article>
                </div>
              </template>
              <div
                v-else
                class="archived-preview-empty archived-preview-welcome"
              >
                <div class="archived-preview-welcome-mark" aria-hidden="true">
                  <svg viewBox="0 0 48 48" fill="none">
                    <path
                      d="M12 8.5h17.5L36 15v24.5H12V8.5Z"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M29 8.5V15h7M17.5 22h13M17.5 28h9M17.5 34h6"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M35.5 30.5v7M32 34h7"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                    />
                  </svg>
                </div>
                <p class="archived-preview-welcome-eyebrow">归档空间</p>
                <h3>找回过去的工作上下文</h3>
                <p class="archived-preview-welcome-copy">
                  这里保存了已经归档的主会话和子会话。你可以浏览历史记录，查看完整对话内容，并在需要时恢复到当前项目。
                </p>
                <div class="archived-preview-welcome-steps">
                  <div>
                    <span>1</span>
                    <p>在左侧展开项目，选择一条归档历史</p>
                  </div>
                  <div>
                    <span>2</span>
                    <p>在右侧预览对话内容，确认是否需要继续</p>
                  </div>
                  <div>
                    <span>3</span>
                    <p>点击“恢复会话”，回到项目会话列表</p>
                  </div>
                </div>
                <div class="archived-preview-welcome-tip">
                  <span aria-hidden="true">⌁</span>
                  <strong>请在左侧选择一个归档历史</strong>
                  <small>选择后即可查看详情或恢复历史对话</small>
                </div>
              </div>
            </section>
          </div>
        </section>
      </div>
    </Transition>
    <div
      v-if="chatTextSelection.visible"
      class="chat-selection-popover"
      :style="chatTextSelectionStyle"
      @mousedown.stop
      @mouseup.stop
      @click.stop
    >
      <div class="chat-selection-actions">
        <button type="button" @click="translateChatTextSelection">
          {{
            chatTextSelection.translating
              ? t("agent.selectionTranslating")
              : t("agent.selectionTranslate")
          }}
        </button>
        <button type="button" @click="addSelectionToMainChat">
          {{ t("agent.selectionAddToChat") }}
        </button>
        <button type="button" @click="addSelectionToSideChat">
          {{ t("agent.selectionAddToSideChat") }}
        </button>
        <div
          v-if="
            chatTextSelection.filePath && !chatTextSelection.fileCheckPending
          "
          class="chat-selection-open-file-wrap"
        >
          <button
            type="button"
            class="chat-selection-open-file-trigger"
            :aria-expanded="chatTextSelection.openFileMenuOpen"
            @click="toggleSelectionOpenFileMenu"
          >
            {{ t("agent.selectionOpenFile") }}
            <span aria-hidden="true">⌄</span>
          </button>
          <div
            v-if="chatTextSelection.openFileMenuOpen"
            class="chat-selection-open-file-menu"
          >
            <button type="button" @click="openSelectedFile('vscode')">
              {{
                chatTextSelection.fileLine
                  ? t("agent.selectionOpenVscodeAtLine", {
                      line: chatTextSelection.fileLine,
                    })
                  : t("agent.selectionOpenVscode")
              }}
            </button>
            <button type="button" @click="openSelectedFile('cursor')">
              {{
                chatTextSelection.fileLine
                  ? t("agent.selectionOpenCursorAtLine", {
                      line: chatTextSelection.fileLine,
                    })
                  : t("agent.selectionOpenCursor")
              }}
            </button>
            <button type="button" @click="openSelectedFileInBuiltinEditor">
              {{
                chatTextSelection.fileLine
                  ? `打开内置侧边栏代码编辑器 第 ${chatTextSelection.fileLine} 行`
                  : "打开内置侧边栏代码编辑器"
              }}
            </button>
            <button type="button" @click="openSelectedFileInFinder">
              {{ t("agent.selectionOpenFileInFinder") }}
            </button>
            <button type="button" @click="openSelectedFileInFileParser">
              {{ t("agent.selectionOpenFileParser") }}
            </button>
          </div>
        </div>
      </div>
      <div
        v-if="chatTextSelection.translation || chatTextSelection.error"
        class="chat-selection-result"
      >
        <div
          v-if="chatTextSelection.translationProvider"
          class="chat-selection-provider"
        >
          <span>{{
            t("agent.selectionTranslatedBy", {
              provider:
                chatTextSelection.translationProvider === "baidu"
                  ? "Baidu"
                  : "AI",
            })
          }}</span>
          <button
            type="button"
            class="chat-selection-copy"
            @click="copyChatTextTranslation"
          >
            {{
              chatTextSelection.translationCopied
                ? t("agent.selectionCopied")
                : t("agent.selectionCopy")
            }}
          </button>
        </div>
        <p v-if="chatTextSelection.translation">
          {{ chatTextSelection.translation }}
        </p>
        <p v-else class="chat-selection-error">{{ chatTextSelection.error }}</p>
      </div>
    </div>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div v-if="contextLimitConfirmOpen" class="context-limit-overlay">
          <section
            class="context-limit-modal"
            role="dialog"
            aria-modal="true"
            aria-label="模型上下文提醒"
          >
            <button
              type="button"
              class="context-limit-close"
              aria-label="关闭"
              @click="closeContextLimitConfirm"
            >
              ×
            </button>
            <div class="context-limit-icon" aria-hidden="true">!</div>
            <p class="context-limit-eyebrow">上下文提醒</p>
            <h3>当前模型上下文已达90%，即将到达上限。</h3>
            <p class="context-limit-desc">
              {{
                contextLimitScope === "side"
                  ? "是否开启一个新的子会话，避免模型在本次工作进行中时中断？"
                  : "是否开启一个新的会话，避免模型在本次工作进行中时中断？"
              }}
            </p>
            <footer class="context-limit-actions">
              <button
                type="button"
                class="context-limit-primary"
                @click="openContextLimitNewSession"
              >
                {{
                  contextLimitScope === "side" ? "开启新子会话" : "开启新会话"
                }}
              </button>
              <button
                type="button"
                class="context-limit-secondary"
                @click="continueContextLimitPendingAction"
              >
                继续
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="shareDialogOpen"
          class="share-dialog-overlay"
          @click.self="closeShareDialog"
        >
          <section
            class="share-dialog-modal"
            role="dialog"
            aria-modal="true"
            aria-label="官方网站"
          >
            <button
              type="button"
              class="share-dialog-close"
              aria-label="关闭"
              @click="closeShareDialog"
            >
              ×
            </button>
            <div
              class="share-dialog-icon"
              :class="{ success: shareDialogCopied }"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24">
                <path
                  v-if="shareDialogCopied"
                  fill="currentColor"
                  d="M9.2 16.6 4.95 12.35l1.4-1.4 2.85 2.85 8.45-8.45 1.4 1.4L9.2 16.6Z"
                />
                <path
                  v-else
                  fill="currentColor"
                  d="M12 2a7 7 0 0 0-7 7v1.2A4.5 4.5 0 0 0 6.5 19h2.1v-2H6.5A2.5 2.5 0 0 1 4 14.5 2.5 2.5 0 0 1 6.5 12H7V9a5 5 0 0 1 9.7-1.72l.28.78.82.1A3.5 3.5 0 0 1 17.5 15h-2.1v2h2.1a5.5 5.5 0 0 0 1.2-10.87A7 7 0 0 0 12 2Zm.7 9.3a1 1 0 0 0-1.4 0l-3 3 1.4 1.4 1.3-1.29V22h2v-7.59l1.3 1.29 1.4-1.4-3-3Z"
                />
              </svg>
            </div>
            <p class="share-dialog-eyebrow">
              {{ shareDialogCopied ? "已复制到剪贴板" : "复制失败" }}
            </p>
            <h3>
              {{
                shareDialogCopied ? "分享地址已准备好" : "请手动复制分享地址"
              }}
            </h3>
            <p class="share-dialog-desc">
              {{
                shareDialogCopied
                  ? "你可以直接粘贴到飞书、微信或浏览器中打开。"
                  : "当前环境未能自动写入剪贴板，可以点击下方按钮重试。"
              }}
            </p>
            <div class="share-dialog-url-row">
              <span>{{ shareDialogUrl }}</span>
              <button type="button" @click="copyShareDialogUrl">复制</button>
            </div>
            <div class="share-dialog-actions">
              <button
                type="button"
                class="share-dialog-primary"
                @click="closeShareDialog"
              >
                知道了
              </button>
              <button
                type="button"
                class="share-dialog-primary jump"
                @click="jumpToOfficialWebsite"
              >
                跳转
              </button>
            </div>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="conversationPosterOpen"
          class="conversation-poster-overlay"
          @click.self="closeConversationPoster"
        >
          <section
            class="conversation-poster-modal"
            role="dialog"
            aria-modal="true"
            :aria-label="t('agent.shareCurrentConversation')"
          >
            <header class="conversation-poster-head">
              <div>
                <p>{{ t("agent.shareCurrentConversation") }}</p>
                <h3>{{ t("agent.conversationPosterPreview") }}</h3>
              </div>
              <button
                type="button"
                class="conversation-poster-close"
                :aria-label="t('common.close')"
                @click="closeConversationPoster"
              >
                ×
              </button>
            </header>
            <div class="conversation-poster-body">
              <img
                v-if="conversationPosterUrl"
                :src="conversationPosterUrl"
                :alt="t('agent.conversationPosterPreview')"
              />
            </div>
            <footer class="conversation-poster-actions">
              <button type="button" @click="closeConversationPoster">
                {{ t("common.close") }}
              </button>
              <button
                type="button"
                class="conversation-poster-download"
                @click="downloadConversationPoster"
              >
                {{ t("agent.downloadPoster") }}
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="translateModalOpen"
          class="ai-translate-overlay"
          @click.self="closeTranslateModal"
        >
          <section
            class="ai-translate-modal"
            role="dialog"
            aria-modal="true"
            aria-label="AI翻译"
          >
            <header class="ai-translate-head">
              <h3>
                {{ t("agent.aiTranslateTitle")
                }}<span>{{ t("agent.aiTranslateDefaultModelHint") }}</span>
              </h3>
              <button
                type="button"
                class="ai-translate-close"
                @click="closeTranslateModal"
              >
                ×
              </button>
            </header>
            <div class="ai-translate-body">
              <div class="ai-translate-pane">
                <div class="ai-translate-toolbar">
                  <span>输入文本</span>
                  <button
                    v-if="translateInput"
                    type="button"
                    @click="
                      translateInput = '';
                      translateResult = '';
                      aiTranslateError = '';
                    "
                  >
                    清空
                  </button>
                </div>
                <textarea
                  v-model="translateInput"
                  class="ai-translate-textarea"
                  placeholder="请输入需要翻译的文本..."
                  maxlength="5000"
                  autofocus
                />
                <div class="ai-translate-foot">
                  <span>{{ translateInput.length }}/5000</span>
                  <button
                    type="button"
                    class="ai-translate-primary"
                    :disabled="!translateInput.trim() || translateLoading"
                    @click="translateText"
                  >
                    {{ translateLoading ? "翻译中..." : "AI翻译" }}
                  </button>
                </div>
              </div>
              <div class="ai-translate-pane result">
                <div class="ai-translate-toolbar">
                  <span>AI大模型翻译</span>
                  <button
                    v-if="translateResult"
                    type="button"
                    @click="copyTranslateResult"
                  >
                    {{ translateCopied ? "已复制" : "复制译文" }}
                  </button>
                </div>
                <div class="ai-translate-result">
                  <p v-if="translateResult">{{ translateResult }}</p>
                  <p v-else-if="aiTranslateError" class="ai-translate-error">
                    {{ aiTranslateError }}
                  </p>
                  <p v-else class="ai-translate-placeholder">
                    翻译结果会显示在这里
                  </p>
                </div>
                <div v-if="translateResult" class="ai-translate-divider">
                  <span>以上为AI翻译结果</span>
                </div>
              </div>
            </div>
          </section>
        </div>
      </Transition>
    </Teleport>
    <MarkdownParseModal
      :open="markdownParseModalOpen"
      @close="closeMarkdownParseModal"
    />
    <TechnicalDocSinkModal
      :open="technicalDocModalOpen"
      :session-id="technicalDocTarget?.sessionId ?? currentSession?.id ?? ''"
      :project-id="currentSession?.projectId ?? ''"
      :session-title="
        technicalDocTarget?.title ??
        (currentSession ? translateSessionTitle(i18n, currentSession.title) : '')
      "
      @close="closeTechnicalDocModal"
      @saved="onTechnicalDocSaved"
    />
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="parallelRequirementModalOpen"
          class="modal-overlay parallel-requirement-modal-overlay"
          @mousedown.self="closeParallelRequirementModal"
        >
          <section
            class="parallel-requirement-modal"
            role="dialog"
            aria-modal="true"
            :aria-label="
              parallelRequirementModalEditingId ? '编辑需求' : '新增需求'
            "
          >
            <header class="parallel-requirement-modal-head">
              <div>
                <p>
                  {{
                    parallelRequirementModalEditingId ? "编辑需求" : "创建需求"
                  }}
                </p>
                <h3>
                  {{
                    parallelRequirementModalEditingId ? "编辑需求" : "新增需求"
                  }}
                </h3>
              </div>
              <button
                type="button"
                :disabled="
                  parallelRequirementsSaving ||
                  parallelRequirementModalGeneratingBranch
                "
                @click="closeParallelRequirementModal"
              >
                ×
              </button>
            </header>
            <div class="parallel-requirement-modal-body">
              <label class="parallel-requirement-field">
                <span>需求名称</span>
                <input
                  v-model="parallelRequirementModalName"
                  type="text"
                  placeholder="请输入需求名称"
                  autofocus
                  @blur="refreshParallelRequirementTargetBranch"
                  @keydown.enter.prevent="addParallelRequirementItem()"
                />
              </label>
              <label class="parallel-requirement-field">
                <span>目标分支</span>
                <div class="parallel-requirement-branch-input-wrap">
                  <input
                    v-model="parallelRequirementModalTargetBranch"
                    type="text"
                    placeholder="/8ForgeCache/***"
                    @keydown.enter.prevent="addParallelRequirementItem()"
                  />
                  <button
                    type="button"
                    :disabled="
                      parallelRequirementModalGeneratingBranch ||
                      !parallelRequirementModalName.trim()
                    "
                    @click="refreshParallelRequirementTargetBranch"
                  >
                    {{
                      parallelRequirementModalGeneratingBranch
                        ? "生成中"
                        : "AI生成"
                    }}
                  </button>
                </div>
              </label>
              <p class="parallel-requirement-modal-hint">
                目标分支由 AI 按 /8ForgeCache/***
                规则自动生成并注入，可按需手动调整。
              </p>
              <p
                v-if="parallelRequirementModalError"
                class="parallel-requirement-modal-error"
              >
                {{ parallelRequirementModalError }}
              </p>
            </div>
            <footer class="parallel-requirement-modal-actions">
              <button
                type="button"
                :disabled="
                  parallelRequirementsSaving ||
                  parallelRequirementModalGeneratingBranch
                "
                @click="closeParallelRequirementModal"
              >
                取消
              </button>
              <button
                type="button"
                class="parallel-requirement-modal-primary"
                :disabled="
                  parallelRequirementsSaving ||
                  parallelRequirementModalGeneratingBranch ||
                  !parallelRequirementModalName.trim() ||
                  !parallelRequirementModalTargetBranch.trim()
                "
                @click="addParallelRequirementItem()"
              >
                {{ parallelRequirementsSaving ? "保存中..." : "确定" }}
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="parallelGroupModalOpen"
          class="modal-overlay parallel-group-modal-overlay"
          @mousedown.self="closeParallelRequirementGroupModal"
        >
          <section
            class="parallel-group-modal"
            role="dialog"
            aria-modal="true"
            aria-label="新增需求分组"
          >
            <header class="parallel-group-modal-head">
              <div>
                <p>需求分组</p>
                <h3>新增分组</h3>
              </div>
              <button
                type="button"
                :disabled="parallelRequirementsSaving"
                @click="closeParallelRequirementGroupModal"
              >
                ×
              </button>
            </header>
            <div class="parallel-group-modal-body">
              <label class="parallel-group-field">
                <span>分组名称</span>
                <input
                  v-model="parallelGroupModalName"
                  type="text"
                  placeholder="请输入分组名称"
                  autofocus
                  @keydown.enter.prevent="addParallelRequirementGroup"
                />
              </label>
              <label class="parallel-group-field">
                <span>基线分支</span>
                <select
                  v-model="parallelGroupModalBaselineBranch"
                  :disabled="
                    parallelLocalGitBranchesLoading ||
                    !parallelLocalGitBranches.length
                  "
                >
                  <option value="" disabled>
                    {{
                      parallelLocalGitBranchesLoading
                        ? "加载本地分支中..."
                        : "请选择基线分支"
                    }}
                  </option>
                  <option
                    v-for="branch in parallelLocalGitBranches"
                    :key="branch"
                    :value="branch"
                  >
                    {{ branch
                    }}{{ branch === gitCommitCurrentBranch ? "（当前）" : "" }}
                  </option>
                </select>
              </label>
              <p
                v-if="parallelGroupModalError"
                class="parallel-group-modal-error"
              >
                {{ parallelGroupModalError }}
              </p>
              <p
                v-else-if="
                  !parallelLocalGitBranchesLoading &&
                  !parallelLocalGitBranches.length
                "
                class="parallel-group-modal-hint"
              >
                未读取到本地分支，请确认当前项目是 Git 仓库。
              </p>
            </div>
            <footer class="parallel-group-modal-actions">
              <button
                type="button"
                :disabled="parallelRequirementsSaving"
                @click="closeParallelRequirementGroupModal"
              >
                取消
              </button>
              <button
                type="button"
                class="parallel-group-modal-primary"
                :disabled="
                  parallelRequirementsSaving ||
                  parallelLocalGitBranchesLoading ||
                  !parallelGroupModalBaselineBranch
                "
                @click="addParallelRequirementGroup"
              >
                {{ parallelRequirementsSaving ? "保存中..." : "确定" }}
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="pendingCompleteParallelRequirementId"
          class="modal-overlay parallel-complete-modal-overlay"
          @mousedown.self="cancelCompleteParallelRequirement()"
        >
          <section
            class="parallel-complete-modal"
            role="dialog"
            aria-modal="true"
            aria-label="确认完成需求"
          >
            <button
              type="button"
              class="parallel-complete-close"
              aria-label="关闭"
              :disabled="Boolean(completingParallelRequirementId)"
              @click="cancelCompleteParallelRequirement()"
            >
              ×
            </button>
            <div class="parallel-complete-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M9.2 16.6 4.95 12.35l1.4-1.4 2.85 2.85 8.45-8.45 1.4 1.4L9.2 16.6Z"
                />
              </svg>
            </div>
            <p class="parallel-complete-eyebrow">完成需求</p>
            <h3>
              确认完成「{{ pendingCompleteParallelRequirementTitle }}」吗？
            </h3>
            <p class="parallel-complete-desc">
              完成后会切回基线分支，并删除下面的目标分支；需求将标记为已完成。
            </p>
            <div class="parallel-complete-branch-card">
              <span>目标分支</span>
              <code>{{ pendingCompleteParallelRequirementBranch }}</code>
            </div>
            <footer class="parallel-complete-actions">
              <button
                type="button"
                class="parallel-complete-secondary"
                :disabled="Boolean(completingParallelRequirementId)"
                @click="cancelCompleteParallelRequirement()"
              >
                取消
              </button>
              <button
                type="button"
                class="parallel-complete-primary"
                :disabled="Boolean(completingParallelRequirementId)"
                @click="confirmCompleteParallelRequirement"
              >
                <span
                  v-if="completingParallelRequirementId"
                  class="parallel-complete-button-spinner"
                  aria-hidden="true"
                ></span>
                <span>{{
                  completingParallelRequirementId ? "处理中..." : "确认完成"
                }}</span>
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="modal-fade">
        <div
          v-if="pendingDeleteParallelRequirementId"
          class="modal-overlay parallel-complete-modal-overlay parallel-delete-modal-overlay"
          @mousedown.self="cancelDeleteParallelRequirement()"
        >
          <section
            class="parallel-complete-modal parallel-delete-modal"
            role="dialog"
            aria-modal="true"
            aria-label="确认删除需求"
          >
            <button
              type="button"
              class="parallel-complete-close"
              aria-label="关闭"
              :disabled="Boolean(deletingParallelRequirementId)"
              @click="cancelDeleteParallelRequirement()"
            >
              ×
            </button>
            <div
              class="parallel-complete-icon parallel-delete-icon"
              aria-hidden="true"
            >
              <svg viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M7 3.5A2.5 2.5 0 0 1 9.5 1h5A2.5 2.5 0 0 1 17 3.5V4h3a1 1 0 1 1 0 2h-1.08l-.76 12.08A3.2 3.2 0 0 1 14.97 21H9.03a3.2 3.2 0 0 1-3.19-2.92L5.08 6H4a1 1 0 0 1 0-2h3v-.5ZM9 4h6v-.5a.5.5 0 0 0-.5-.5h-5a.5.5 0 0 0-.5.5V4Zm-1.92 2 .75 11.95A1.2 1.2 0 0 0 9.03 19h5.94a1.2 1.2 0 0 0 1.2-1.05L16.92 6H7.08ZM10 8.5a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Zm4 0a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Z"
                />
              </svg>
            </div>
            <p class="parallel-complete-eyebrow parallel-delete-eyebrow">
              删除需求
            </p>
            <h3>确认删除「{{ pendingDeleteParallelRequirementTitle }}」吗？</h3>
            <p class="parallel-complete-desc">
              删除后会移除该需求内容及隔离子会话记录，此操作无法撤销。
            </p>
            <div
              class="parallel-complete-branch-card parallel-delete-branch-card"
            >
              <span>目标分支</span>
              <code>{{ pendingDeleteParallelRequirementBranch }}</code>
            </div>
            <footer class="parallel-complete-actions">
              <button
                type="button"
                class="parallel-complete-secondary"
                :disabled="Boolean(deletingParallelRequirementId)"
                @click="cancelDeleteParallelRequirement()"
              >
                取消
              </button>
              <button
                type="button"
                class="parallel-complete-primary parallel-delete-primary"
                :disabled="Boolean(deletingParallelRequirementId)"
                @click="confirmDeleteParallelRequirement"
              >
                <span
                  v-if="deletingParallelRequirementId"
                  class="parallel-complete-button-spinner"
                  aria-hidden="true"
                ></span>
                <span>{{
                  deletingParallelRequirementId ? "删除中..." : "确认删除"
                }}</span>
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <ImagePreviewModal />
    <Teleport to="body">
      <div
        v-if="imageContextMenu.visible"
        class="image-context-menu"
        :style="{
          left: `${imageContextMenu.left}px`,
          top: `${imageContextMenu.top}px`,
        }"
        @click.stop
        @contextmenu.prevent.stop
      >
        <button type="button" @click="copyContextImage">
          {{ t("agent.copyImage") }}
        </button>
      </div>
    </Teleport>
    <Teleport to="body">
      <Transition name="project-side-tab-menu-fade">
        <div
          v-if="projectSideTabContextMenu.visible"
          class="project-side-tab-context-backdrop"
          @mousedown.self="hideProjectSideTabContextMenu"
          @click.self="hideProjectSideTabContextMenu"
          @contextmenu.prevent="hideProjectSideTabContextMenu"
        >
          <div
            class="project-side-tab-context-menu"
            role="menu"
            :style="{
              left: `${projectSideTabContextMenu.left}px`,
              top: `${projectSideTabContextMenu.top}px`,
            }"
            @mousedown.stop
            @click.stop
            @contextmenu.prevent.stop
          >
            <button
              type="button"
              role="menuitem"
              class="project-side-tab-context-item"
              :disabled="!canDeleteContextMenuTab"
              :title="
                canDeleteContextMenuTab
                  ? t('agent.projectSideTabContextDelete')
                  : t('agent.projectSideTabContextDeleteDisabled')
              "
              @click="requestDeleteProjectSideTabFromContextMenu"
            >
              {{ t("agent.projectSideTabContextDelete") }}
            </button>
            <button
              type="button"
              role="menuitem"
              class="project-side-tab-context-item"
              :disabled="!projectSideTabsToRight.length"
              :title="
                projectSideTabsToRight.length
                  ? t('agent.projectSideTabContextDeleteRight')
                  : t('agent.projectSideTabContextNoRightTabs')
              "
              @click="requestDeleteProjectSideTabsFromContextMenu('right')"
            >
              {{ t("agent.projectSideTabContextDeleteRight") }}
            </button>
            <button
              type="button"
              role="menuitem"
              class="project-side-tab-context-item"
              :disabled="!projectSideOtherTabs.length"
              :title="
                projectSideOtherTabs.length
                  ? t('agent.projectSideTabContextDeleteOthers')
                  : t('agent.projectSideTabContextNoOtherTabs')
              "
              @click="requestDeleteProjectSideTabsFromContextMenu('others')"
            >
              {{ t("agent.projectSideTabContextDeleteOthers") }}
            </button>
            <div class="project-side-tab-context-divider" aria-hidden="true"></div>
            <button
              type="button"
              role="menuitem"
              class="project-side-tab-context-item is-danger"
              :disabled="!projectSideAllTabs.length"
              :title="
                projectSideAllTabs.length
                  ? t('agent.projectSideTabContextDeleteAll')
                  : t('agent.projectSideTabContextNoTabs')
              "
              @click="requestDeleteProjectSideTabsFromContextMenu('all')"
            >
              {{ t("agent.projectSideTabContextDeleteAll") }}
            </button>
          </div>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="browser-context-menu-fade">
        <div
          v-if="browserContextMenu.visible"
          class="browser-context-menu-backdrop"
          @mousedown.self="hideBrowserContextMenu"
          @click.self="hideBrowserContextMenu"
          @contextmenu.prevent="hideBrowserContextMenu"
        >
          <div
            class="browser-context-menu"
            :style="{
              left: `${browserContextMenu.left}px`,
              top: `${browserContextMenu.top}px`,
            }"
            @mousedown.stop
            @click.stop
            @contextmenu.prevent.stop
          >
            <template v-for="item in browserContextMenuItems" :key="item.id">
              <div
                v-if="item.id === 'separator'"
                class="browser-context-menu-separator"
              ></div>
              <button
                v-else
                type="button"
                class="browser-context-menu-item"
                :class="{
                  disabled: item.disabled,
                  'browser-context-menu-item-featured': [
                    'addDomToMainChat',
                    'openDomInVscode',
                    'openDomInCursor',
                  ].includes(item.id),
                  'browser-context-menu-item-vscode':
                    item.id === 'openDomInVscode',
                  'browser-context-menu-item-cursor':
                    item.id === 'openDomInCursor',
                }"
                :disabled="item.disabled"
                @click="performBrowserContextMenuAction(item)"
              >
                <span class="browser-context-menu-label">{{ item.label }}</span>
                <span
                  v-if="item.shortcut"
                  class="browser-context-menu-shortcut"
                  >{{ item.shortcut }}</span
                >
              </button>
            </template>
          </div>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="global-search-fade">
        <div
          v-if="globalSearchOpen"
          class="global-search-popover"
          :style="globalSearchStyle"
          @mousedown.stop
          @click.stop
        >
          <div class="global-search-shell">
            <input
              ref="globalSearchInputEl"
              v-model="globalSearchQuery"
              type="search"
              class="global-search-input"
              placeholder="搜索"
              aria-label="搜索"
              @input="handleGlobalSearchInput"
              @keydown="handleGlobalSearchKeydown"
            />
            <div class="global-search-meta">
              <span class="global-search-scope">{{
                globalSearchScopeLabel
              }}</span>
              <span class="global-search-count">{{
                globalSearchStatus || "0/0"
              }}</span>
              <button
                type="button"
                class="global-search-nav"
                :disabled="!globalSearchQuery.trim()"
                aria-label="上一个"
                @click="performGlobalSearch('previous')"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8 5.5 3.8 9.7l.7.7L8 6.9l3.5 3.5.7-.7L8 5.5Z"
                  />
                </svg>
              </button>
              <button
                type="button"
                class="global-search-nav"
                :disabled="!globalSearchQuery.trim()"
                aria-label="下一个"
                @click="performGlobalSearch('next')"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8 10.5 12.2 6.3l-.7-.7L8 9.1 4.5 5.6l-.7.7 4.2 4.2Z"
                  />
                </svg>
              </button>
              <button
                type="button"
                class="global-search-close"
                aria-label="关闭"
                @click="closeGlobalSearch"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M4.7 4.7 11.3 11.3M11.3 4.7 4.7 11.3"
                    stroke="currentColor"
                    stroke-width="1.6"
                    stroke-linecap="round"
                  />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
    <FloatingTooltip :tooltip="projectSideButtonTooltip" />
  </div>
</template>

<style scoped>
.global-search-popover {
  position: fixed;
  z-index: 2700;
  width: min(25rem, calc(100vw - 2rem));
  -webkit-app-region: no-drag;
}

.global-search-shell {
  display: grid;
  grid-template-columns: minmax(8rem, 1fr) auto;
  align-items: center;
  gap: 0.42rem;
  padding: 0.38rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.82rem;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: 0 16px 42px rgba(65, 50, 35, 0.18);
  backdrop-filter: blur(16px);
}

.global-search-input {
  min-width: 0;
  height: 2rem;
  box-sizing: border-box;
  padding: 0 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.58rem;
  outline: none;
  background: rgba(255, 255, 255, 0.98);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 13.5px;
  font-weight: 760;
}

.global-search-input:focus {
  border-color: rgba(184, 149, 106, 0.48);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.12);
}

.global-search-meta {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
}

.global-search-scope,
.global-search-count {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 850;
  white-space: nowrap;
}

.global-search-count {
  min-width: 2.5rem;
  color: var(--text-muted);
  text-align: center;
}

.global-search-nav,
.global-search-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  padding: 0;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.global-search-nav svg,
.global-search-close svg {
  width: 1rem;
  height: 1rem;
}

.global-search-nav:hover:not(:disabled),
.global-search-close:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  transform: none;
}

.global-search-nav:disabled {
  cursor: not-allowed;
  opacity: 0.38;
}

.global-search-fade-enter-active,
.global-search-fade-leave-active {
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}

.global-search-fade-enter-from,
.global-search-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.chat-search-root {
  min-width: 0;
}

.chat-search-root :deep(.global-search-mark) {
  border-radius: 0.18rem;
  background: #ffe28a;
  color: inherit;
  padding: 0 0.08rem;
}

.chat-search-root :deep(.global-search-mark.active) {
  background: #ff9f43;
  box-shadow: 0 0 0 2px rgba(255, 159, 67, 0.32);
}

.codegraph-init-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 2400;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.28);
  backdrop-filter: blur(8px);
  -webkit-app-region: no-drag;
}

.codegraph-init-dialog {
  width: min(31rem, calc(100vw - 3rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 16px;
  background: linear-gradient(145deg, #fffdf9, #f8f0e6);
  color: var(--text);
  box-shadow:
    var(--shadow-float),
    0 24px 70px rgba(82, 68, 52, 0.2);
}

.codegraph-init-dialog-header {
  padding: 1rem 1.15rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

.codegraph-init-dialog-header h2 {
  margin: 0;
  color: var(--text);
  font-size: var(--text-lg);
  font-weight: 800;
}

.codegraph-init-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  padding: 1rem 1.15rem;
}

.codegraph-init-message {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 650;
  line-height: 1.65;
}

.codegraph-init-learn-more {
  align-self: flex-start;
  min-height: 2.1rem;
  padding: 0 0.75rem;
  border: 1px solid rgba(77, 125, 99, 0.24);
  border-radius: 8px;
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  font-size: var(--text-sm);
  font-weight: 750;
  cursor: pointer;
}

.codegraph-init-learn-more:hover:not(:disabled) {
  border-color: rgba(63, 111, 89, 0.42);
  background: rgba(77, 125, 99, 0.14);
  color: #315b47;
}

.codegraph-init-learn-more:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.codegraph-init-path {
  margin: -0.2rem 0 0;
  padding: 0.55rem 0.65rem;
  overflow-wrap: anywhere;
  border: 1px solid rgba(77, 125, 99, 0.16);
  border-radius: 8px;
  background: rgba(77, 125, 99, 0.06);
  color: #3f6f59;
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.45;
}

.codegraph-init-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  padding: 0.85rem 1.15rem 1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.14);
}

.codegraph-init-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
}

.codegraph-init-never-remind {
  min-height: 2.2rem;
  padding: 0 0.2rem;
  border: 0;
  background: transparent;
  color: var(--text-faint);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 700;
}

.codegraph-init-never-remind:hover:not(:disabled) {
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  transform: none;
}

.codegraph-init-never-remind:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.worktree-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 2300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.28);
  backdrop-filter: blur(8px);
  -webkit-app-region: no-drag;
}

.worktree-dialog {
  width: min(430px, calc(100vw - 3rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 1.25rem;
  background: linear-gradient(
    145deg,
    rgba(255, 253, 249, 0.98),
    rgba(248, 240, 230, 0.96)
  );
  box-shadow:
    var(--shadow-float),
    0 24px 70px rgba(65, 50, 35, 0.22);
}

.worktree-dialog-head {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.1rem 1.2rem 0.85rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.14);
}

.worktree-dialog-head h2 {
  margin: 0;
  color: var(--text-heading);
  font-size: 18.5px;
  font-weight: 900;
}

.worktree-dialog-head p {
  margin: 0.48rem 0 0;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.55;
}

.worktree-dialog-head button {
  flex-shrink: 0;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.worktree-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1.05rem 1.2rem;
}

.worktree-field {
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 850;
}

.worktree-field input {
  width: 100%;
  height: 2.65rem;
  box-sizing: border-box;
  padding: 0 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.9rem;
  outline: none;
  background: rgba(255, 255, 255, 0.95);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 15px;
  font-weight: 780;
}

.worktree-field input:focus {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.12);
}

.worktree-path-hint,
.worktree-error {
  margin: 0;
  font-size: 12.5px;
  font-weight: 750;
  line-height: 1.5;
  word-break: break-all;
}

.worktree-path-hint {
  color: var(--text-faint);
}

.worktree-error {
  color: var(--danger);
}

.worktree-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.68rem;
  padding: 0.9rem 1.2rem 1.1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.12);
}

.worktree-dialog-actions button {
  min-width: 5.1rem;
  height: 2.35rem;
  padding: 0 0.95rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-weight: 900;
}

.worktree-dialog-actions .worktree-dialog-primary {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 12px 24px rgba(184, 149, 106, 0.28);
}

.worktree-dialog-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.parallel-complete-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 2400;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.34);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
}

.parallel-complete-modal-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.parallel-complete-modal {
  position: relative;
  width: min(430px, calc(100vw - 3rem));
  padding: 1.65rem;
  overflow: hidden;
  border: 1px solid rgba(52, 132, 82, 0.2);
  border-radius: 1.35rem;
  background:
    radial-gradient(circle at 18% 0%, rgba(52, 132, 82, 0.14), transparent 36%),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(240, 249, 244, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(34, 72, 49, 0.24);
  text-align: center;
}

.parallel-complete-close {
  position: absolute;
  top: 0.82rem;
  right: 0.82rem;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(52, 132, 82, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.parallel-complete-close:hover:not(:disabled) {
  background: rgba(52, 132, 82, 0.16);
  color: var(--text);
  transform: none;
}

.parallel-complete-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.35rem;
  height: 4.35rem;
  margin: 0.25rem auto 0.95rem;
  border-radius: 1.45rem;
  background: linear-gradient(145deg, #dff7ea 0%, #b7e5cc 100%);
  color: #2f7d4d;
  box-shadow:
    0 16px 34px rgba(52, 132, 82, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.parallel-complete-icon svg {
  width: 2.15rem;
  height: 2.15rem;
}

.parallel-complete-eyebrow {
  margin: 0 0 0.35rem;
  color: #2f7d4d;
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.parallel-complete-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 20px;
  font-weight: 900;
  line-height: 1.38;
}

.parallel-complete-desc {
  margin: 0.65rem auto 1.05rem;
  max-width: 22rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.55;
}

.parallel-complete-branch-card {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  padding: 0.72rem 0.85rem;
  border: 1px solid rgba(52, 132, 82, 0.16);
  border-radius: 0.95rem;
  background: rgba(255, 255, 255, 0.76);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.82);
  text-align: left;
}

.parallel-complete-branch-card span {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 900;
}

.parallel-complete-branch-card code {
  min-width: 0;
  overflow: hidden;
  color: #2f7d4d;
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.parallel-complete-actions {
  display: flex;
  justify-content: center;
  gap: 0.72rem;
  margin-top: 1.15rem;
}

.parallel-complete-secondary,
.parallel-complete-primary {
  min-width: 7.2rem;
  height: 2.55rem;
  padding: 0 1.05rem;
  border-radius: 999px;
  font-weight: 900;
}

.parallel-complete-secondary {
  border: 1px solid rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
}

.parallel-complete-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  border: 0;
  background: linear-gradient(145deg, #5bb77b 0%, #348452 55%, #2f6f47 100%);
  color: #fff;
  box-shadow: 0 14px 28px rgba(52, 132, 82, 0.3);
}

.parallel-complete-secondary:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.parallel-complete-primary:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-2px);
  box-shadow: 0 18px 34px rgba(52, 132, 82, 0.36);
}

.parallel-complete-secondary:disabled,
.parallel-complete-primary:disabled,
.parallel-complete-close:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}

.parallel-complete-button-spinner {
  width: 0.86rem;
  height: 0.86rem;
  border: 2px solid rgba(255, 255, 255, 0.42);
  border-top-color: #fff;
  border-radius: 50%;
  animation: parallel-demand-spin 0.75s linear infinite;
}

.parallel-delete-modal {
  border-color: rgba(199, 91, 91, 0.2);
  background:
    radial-gradient(circle at 18% 0%, rgba(199, 91, 91, 0.13), transparent 36%),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(255, 244, 241, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(120, 48, 48, 0.22);
}

.parallel-delete-icon {
  background: linear-gradient(145deg, #ffe9e5 0%, #f3b7ad 100%);
  color: var(--danger);
  box-shadow:
    0 16px 34px rgba(199, 91, 91, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.parallel-delete-eyebrow {
  color: var(--danger);
}

.parallel-delete-branch-card {
  border-color: rgba(199, 91, 91, 0.14);
  background: rgba(255, 255, 255, 0.76);
}

.parallel-delete-branch-card code {
  color: var(--danger);
}

.parallel-delete-primary {
  background: linear-gradient(145deg, #e57f73 0%, #c75b5b 56%, #a84242 100%);
  box-shadow: 0 14px 28px rgba(199, 91, 91, 0.28);
}

.parallel-delete-primary:hover:not(:disabled) {
  box-shadow: 0 18px 34px rgba(199, 91, 91, 0.34);
}

.parallel-requirement-modal-overlay,
.parallel-group-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(58, 54, 50, 0.34);
  backdrop-filter: blur(8px);
  -webkit-app-region: no-drag;
}

.parallel-requirement-modal,
.parallel-group-modal {
  width: min(420px, calc(100vw - 2.5rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background: linear-gradient(
    145deg,
    rgba(255, 253, 249, 0.98),
    rgba(248, 240, 230, 0.96)
  );
  box-shadow:
    var(--shadow-float),
    0 24px 70px rgba(65, 50, 35, 0.24);
}

.parallel-requirement-modal-head,
.parallel-group-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.15rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
}

.parallel-requirement-modal-head p,
.parallel-group-modal-head p {
  margin: 0 0 0.18rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 850;
}

.parallel-requirement-modal-head h3,
.parallel-group-modal-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 18px;
  font-weight: 900;
}

.parallel-requirement-modal-head button,
.parallel-group-modal-head button {
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.parallel-requirement-modal-body,
.parallel-group-modal-body {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  padding: 1.15rem;
}

.parallel-requirement-field,
.parallel-group-field {
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
}

.parallel-requirement-field span,
.parallel-group-field span {
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 850;
}

.parallel-requirement-field input,
.parallel-group-field input,
.parallel-group-field select {
  width: 100%;
  height: 2.55rem;
  box-sizing: border-box;
  padding: 0 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.82rem;
  outline: none;
  background: rgba(255, 255, 255, 0.94);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 14px;
  font-weight: 720;
}

.parallel-requirement-field input:focus,
.parallel-group-field input:focus,
.parallel-group-field select:focus {
  border-color: rgba(184, 149, 106, 0.48);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.12);
}

.parallel-requirement-modal-error,
.parallel-requirement-modal-hint,
.parallel-group-modal-error,
.parallel-group-modal-hint {
  margin: 0;
  font-size: 13px;
  font-weight: 750;
  line-height: 1.5;
}

.parallel-requirement-modal-error,
.parallel-group-modal-error {
  color: var(--danger);
}

.parallel-requirement-modal-hint,
.parallel-group-modal-hint {
  color: var(--text-muted);
}

.parallel-requirement-modal-actions,
.parallel-group-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  padding: 0.95rem 1.15rem 1.15rem;
  border-top: 1px solid rgba(184, 149, 106, 0.12);
}

.parallel-requirement-modal-actions button,
.parallel-group-modal-actions button {
  min-width: 4.8rem;
  height: 2.25rem;
  padding: 0 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.8);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-size: 13px;
  font-weight: 850;
}

.parallel-requirement-modal-actions .parallel-requirement-modal-primary,
.parallel-group-modal-actions .parallel-group-modal-primary {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 10px 22px rgba(184, 149, 106, 0.28);
}

.parallel-requirement-modal-actions button:disabled,
.parallel-group-modal-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.parallel-requirement-branch-input-wrap {
  display: flex;
  gap: 0.5rem;
}

.parallel-requirement-branch-input-wrap input {
  flex: 1;
  min-width: 0;
}

.parallel-requirement-branch-input-wrap button {
  flex: 0 0 auto;
  height: 2.55rem;
  padding: 0 0.78rem;
  border: 0;
  border-radius: 0.82rem;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 100%);
  color: #fff;
  box-shadow: 0 8px 18px rgba(184, 149, 106, 0.22);
  font-size: 12.5px;
  font-weight: 880;
}

.parallel-requirement-branch-input-wrap button:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.agent-layout {
  display: flex;
  height: 100%;
  /* 全出血：去掉外层卡片描边/圆角/投影，工作区直接铺满窗口 */
  border: none;
  border-radius: 0;
  overflow: hidden;
  background: var(--surface);
  box-shadow: none;
}

.chat-selection-popover {
  position: fixed;
  z-index: 1600;
  width: max-content;
  max-width: min(420px, calc(100vw - 32px));
  transform: translate(-50%, -100%);
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.96);
  box-shadow: 0 14px 36px rgba(65, 50, 35, 0.16);
  backdrop-filter: blur(12px);
  overflow: visible;
}

.image-context-menu {
  position: fixed;
  /* 必须高于图片放大弹层 `.image-preview-overlay`（ImagePreviewModal，z-index: 5999）。
     ba46599 把弹层从 1405 提到 5999 之后，这里的 2400 就被压在了弹层下面：
     右键监听照旧触发、菜单照旧进 DOM，只是被弹层盖住看不见，表现为「点不出来」。 */
  z-index: 6000;
  min-width: 136px;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-sm);
  background: rgba(255, 252, 247, 0.98);
  box-shadow: var(--shadow-raised-md);
  backdrop-filter: blur(12px);
}

.image-context-menu button {
  width: 100%;
  padding: 0.45rem 0.65rem;
  border: none;
  border-radius: calc(var(--radius-sm) - 4px);
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 650;
  text-align: left;
}

.image-context-menu button:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.browser-context-menu-fade-enter-active,
.browser-context-menu-fade-leave-active {
  transition:
    opacity 0.12s ease,
    transform 0.12s ease;
}

.browser-context-menu-fade-enter-from,
.browser-context-menu-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px) scale(0.98);
}

.browser-context-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2599;
  background: transparent;
}

.browser-context-menu {
  position: fixed;
  z-index: 2600;
  min-width: 286px;
  max-width: 286px;
  padding: 6px;
  border: 1px solid rgba(60, 64, 67, 0.16);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow:
    0 8px 24px rgba(60, 64, 67, 0.16),
    0 2px 6px rgba(60, 64, 67, 0.08);
  backdrop-filter: blur(18px);
  -webkit-app-region: no-drag;
}

.browser-context-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #202124;
  box-shadow: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
}

.browser-context-menu-item:hover:not(:disabled) {
  background: rgba(26, 115, 232, 0.08);
  color: #202124;
  transform: none;
}

.browser-context-menu-item-featured {
  position: relative;
  min-height: 32px;
  margin-bottom: 2px;
  padding-left: 14px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: linear-gradient(
    180deg,
    rgba(255, 253, 249, 0.96),
    rgba(250, 244, 235, 0.9)
  );
  color: var(--primary-hover);
  box-shadow:
    inset 3px 0 0 rgba(184, 149, 106, 0.78),
    0 4px 12px rgba(91, 63, 37, 0.06);
  font-weight: 760;
}

.browser-context-menu-item-featured:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.98),
    rgba(246, 236, 221, 0.94)
  );
  color: var(--primary-hover);
  box-shadow:
    inset 3px 0 0 var(--primary),
    0 6px 16px rgba(91, 63, 37, 0.1);
}

.browser-context-menu-item-vscode {
  border-color: rgba(0, 122, 204, 0.22);
  background: linear-gradient(
    180deg,
    rgba(248, 253, 255, 0.98),
    rgba(235, 247, 253, 0.94)
  );
  color: #0067a9;
  box-shadow:
    inset 3px 0 0 rgba(0, 122, 204, 0.82),
    0 4px 12px rgba(0, 91, 150, 0.07);
}

.browser-context-menu-item-vscode:hover:not(:disabled) {
  border-color: rgba(0, 122, 204, 0.38);
  background: linear-gradient(180deg, #fff, rgba(222, 242, 252, 0.98));
  color: #005b96;
  box-shadow:
    inset 3px 0 0 #007acc,
    0 6px 16px rgba(0, 91, 150, 0.13);
}

.browser-context-menu-item-cursor {
  border-color: rgba(42, 45, 52, 0.2);
  background: linear-gradient(
    180deg,
    rgba(252, 252, 253, 0.98),
    rgba(240, 241, 244, 0.94)
  );
  color: #30323a;
  box-shadow:
    inset 3px 0 0 rgba(49, 52, 61, 0.82),
    0 4px 12px rgba(32, 34, 40, 0.07);
}

.browser-context-menu-item-cursor:hover:not(:disabled) {
  border-color: rgba(42, 45, 52, 0.34);
  background: linear-gradient(180deg, #fff, rgba(231, 232, 236, 0.98));
  color: #202228;
  box-shadow:
    inset 3px 0 0 #31343d,
    0 6px 16px rgba(32, 34, 40, 0.13);
}

.browser-context-menu-item.disabled,
.browser-context-menu-item:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}

.browser-context-menu-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.browser-context-menu-shortcut {
  flex-shrink: 0;
  color: rgba(60, 64, 67, 0.72);
  font-size: 12px;
}

.browser-context-menu-separator {
  height: 1px;
  margin: 6px 4px;
  background: rgba(60, 64, 67, 0.12);
}

.chat-selection-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.28rem;
}

.chat-selection-actions button {
  height: 1.9rem;
  padding: 0 0.62rem;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 750;
  white-space: nowrap;
}

.chat-selection-actions button:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
}

.chat-selection-open-file-wrap {
  position: relative;
}

.chat-selection-actions .chat-selection-open-file-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
}

.chat-selection-open-file-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 0.35rem);
  z-index: 2;
  display: grid;
  min-width: 11.5rem;
  padding: 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.99);
  box-shadow: 0 12px 28px rgba(65, 50, 35, 0.18);
}

.chat-selection-actions .chat-selection-open-file-menu button {
  width: 100%;
  text-align: left;
}

.chat-selection-result {
  max-height: 11rem;
  padding: 0.55rem 0.68rem 0.65rem;
  overflow: auto;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(250, 246, 239, 0.52);
  cursor: text;
  user-select: text;
}

.chat-selection-result p {
  margin: 0;
  color: var(--text);
  font-size: 14px;
  line-height: 1.55;
  white-space: pre-wrap;
  user-select: text;
}

.chat-selection-provider {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  margin-bottom: 0.28rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.chat-selection-copy {
  padding: 0.1rem 0.36rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.08);
  box-shadow: none;
  font-size: 11px;
  font-weight: 800;
  line-height: 1.2;
}

.chat-selection-copy:hover {
  background: rgba(184, 149, 106, 0.16);
}

.chat-selection-result .chat-selection-error {
  color: var(--danger);
  font-weight: 700;
}

.context-limit-overlay {
  position: fixed;
  inset: 0;
  z-index: 2350;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.34);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
}

.context-limit-modal {
  position: relative;
  width: min(430px, calc(100vw - 3rem));
  padding: 1.55rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 1.35rem;
  background:
    radial-gradient(
      circle at 18% 0%,
      rgba(184, 149, 106, 0.16),
      transparent 34%
    ),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(248, 240, 230, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(65, 50, 35, 0.26);
  text-align: center;
}

.context-limit-close {
  position: absolute;
  top: 0.82rem;
  right: 0.82rem;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.context-limit-close:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text);
  transform: none;
}

.context-limit-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4rem;
  height: 4rem;
  margin: 0.25rem auto 0.9rem;
  border-radius: 1.35rem;
  background: linear-gradient(145deg, #fff7eb 0%, #ead7bd 100%);
  color: var(--primary-hover);
  box-shadow:
    0 16px 34px rgba(184, 149, 106, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  font-size: 32px;
  font-weight: 950;
}

.context-limit-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.context-limit-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 19px;
  font-weight: 900;
  line-height: 1.4;
}

.context-limit-desc {
  margin: 0.65rem auto 1.1rem;
  max-width: 22rem;
  color: var(--text-muted);
  font-size: 14.5px;
  font-weight: 700;
  line-height: 1.55;
}

.context-limit-actions {
  display: flex;
  justify-content: center;
  gap: 0.72rem;
}

.context-limit-primary,
.context-limit-secondary {
  min-width: 7.2rem;
  height: 2.5rem;
  padding: 0 1rem;
  border-radius: 999px;
  font-weight: 900;
}

.context-limit-primary {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 12px 26px rgba(184, 149, 106, 0.28);
}

.context-limit-secondary {
  border: 1px solid rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
}

.context-limit-primary:hover,
.context-limit-secondary:hover {
  transform: translateY(-1px);
}

.share-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 2300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.28);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.share-dialog-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.share-dialog-modal {
  position: relative;
  width: min(430px, calc(100vw - 3rem));
  padding: 1.55rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 1.35rem;
  background:
    radial-gradient(
      circle at 16% 0%,
      rgba(184, 149, 106, 0.16),
      transparent 34%
    ),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(248, 240, 230, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(65, 50, 35, 0.24);
  text-align: center;
}

.share-dialog-close {
  position: absolute;
  top: 0.82rem;
  right: 0.82rem;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.share-dialog-close:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text);
  transform: none;
}

.share-dialog-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.35rem;
  height: 4.35rem;
  margin: 0.45rem auto 0.95rem;
  border-radius: 1.45rem;
  background: linear-gradient(145deg, #fff7eb 0%, #ead7bd 100%);
  color: var(--primary-hover);
  box-shadow:
    0 16px 34px rgba(184, 149, 106, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.share-dialog-icon.success {
  background: linear-gradient(145deg, #dff7ea 0%, #b7e5cc 100%);
  color: #2f7d4d;
}

.share-dialog-icon svg {
  width: 2.15rem;
  height: 2.15rem;
}

.share-dialog-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.share-dialog-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 20.5px;
  font-weight: 900;
  line-height: 1.35;
}

.share-dialog-desc {
  margin: 0.55rem auto 1.05rem;
  max-width: 21rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.55;
}

.share-dialog-url-row {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.45rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.95rem;
  background: rgba(255, 255, 255, 0.78);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.78);
}

.share-dialog-url-row span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  padding: 0 0.35rem;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 780;
  line-height: 2rem;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.share-dialog-url-row button {
  flex-shrink: 0;
  height: 2rem;
  padding: 0 0.78rem;
  border: 0;
  border-radius: 0.72rem;
  background: rgba(184, 149, 106, 0.13);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: 12.5px;
  font-weight: 900;
}

.share-dialog-url-row button:hover {
  background: rgba(184, 149, 106, 0.22);
  transform: none;
}

.share-dialog-actions {
  display: flex;
  justify-content: center;
  gap: 0.72rem;
  margin-top: 1.1rem;
}

.share-dialog-primary {
  min-width: 7.8rem;
  height: 2.55rem;
  padding: 0 1.05rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.74);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-weight: 900;
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease,
    background 0.16s ease,
    border-color 0.16s ease,
    color 0.16s ease;
}

.share-dialog-primary:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.92);
  color: var(--primary-hover);
  transform: translateY(-1px);
  box-shadow: 0 10px 22px rgba(91, 63, 37, 0.12);
}

.share-dialog-primary.jump {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.42rem;
  min-width: 9.2rem;
  border: 0;
  background:
    radial-gradient(
      circle at 24% 0%,
      rgba(255, 255, 255, 0.36),
      transparent 34%
    ),
    linear-gradient(145deg, #e1c79d 0%, #bf9762 52%, #9d7b50 100%);
  color: #fff;
  box-shadow:
    0 14px 28px rgba(184, 149, 106, 0.34),
    inset 0 1px 0 rgba(255, 255, 255, 0.34);
}

.share-dialog-primary.jump::after {
  content: "↗";
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.18rem;
  height: 1.18rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  color: rgba(255, 255, 255, 0.96);
  font-size: 12.5px;
  line-height: 1;
}

.share-dialog-primary.jump:hover {
  color: #fff;
  background:
    radial-gradient(
      circle at 24% 0%,
      rgba(255, 255, 255, 0.42),
      transparent 34%
    ),
    linear-gradient(145deg, #e6cea8 0%, #c79d67 52%, #a98555 100%);
  transform: translateY(-2px);
  box-shadow:
    0 18px 34px rgba(184, 149, 106, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.38);
}

.conversation-poster-overlay {
  position: fixed;
  inset: 0;
  z-index: 2320;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.34);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
}

.conversation-poster-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.conversation-poster-modal {
  display: flex;
  flex-direction: column;
  width: min(600px, calc(100vw - 3rem));
  height: min(86vh, 900px);
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 1.3rem;
  background: linear-gradient(
    145deg,
    rgba(255, 253, 249, 0.98),
    rgba(248, 240, 230, 0.96)
  );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(65, 50, 35, 0.26);
}

.conversation-poster-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.15rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
}

.conversation-poster-head p {
  margin: 0 0 0.18rem;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.06em;
}

.conversation-poster-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 19px;
  font-weight: 900;
}

.conversation-poster-close {
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.conversation-poster-close:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text);
  transform: none;
}

.conversation-poster-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 1rem;
  background:
    radial-gradient(
      circle at 20% 0%,
      rgba(184, 149, 106, 0.08),
      transparent 34%
    ),
    rgba(255, 252, 247, 0.48);
}

.conversation-poster-body img {
  display: block;
  max-width: 100%;
  margin: 0 auto;
  border-radius: 2rem;
  background: #fff;
  box-shadow: 0 18px 45px rgba(65, 50, 35, 0.16);
}

.conversation-poster-actions {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  gap: 0.72rem;
  padding: 0.95rem 1.15rem;
  border-top: 1px solid rgba(184, 149, 106, 0.14);
  background: rgba(255, 255, 255, 0.62);
}

.conversation-poster-actions button {
  min-width: 6.6rem;
  height: 2.42rem;
  padding: 0 1rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.76);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-weight: 900;
}

.conversation-poster-actions button:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.conversation-poster-actions .conversation-poster-download {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 12px 26px rgba(184, 149, 106, 0.28);
}

.conversation-poster-actions .conversation-poster-download:hover {
  /* color: #fff; */
  box-shadow: 0 15px 30px rgba(184, 149, 106, 0.34);
}

.ai-translate-overlay {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2.2rem;
  background: rgba(58, 54, 50, 0.32);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.ai-translate-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.ai-translate-modal {
  display: flex;
  flex-direction: column;
  width: min(1040px, calc(100vw - 4.4rem));
  height: min(650px, calc(100vh - 4.4rem));
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: var(--radius-xl);
  background:
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(248, 240, 230, 0.94)
    ),
    var(--surface);
  box-shadow:
    var(--shadow-float),
    0 30px 90px rgba(65, 50, 35, 0.26);
}

.ai-translate-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 4rem;
  padding: 0 1.35rem 0 1.45rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 255, 255, 0.58);
  backdrop-filter: blur(12px);
}

.ai-translate-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: var(--text-xl);
  font-weight: 850;
  letter-spacing: 0.01em;
}

.ai-translate-head h3 span {
  margin-left: 0.45rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
}

.ai-translate-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.1rem;
  height: 2.1rem;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 23px;
  font-weight: 650;
  line-height: 1;
  padding: 0 0 0.08rem;
}

.ai-translate-close:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
  transform: none;
}

.ai-translate-close:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.ai-translate-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  background: rgba(255, 255, 255, 0.36);
}

.ai-translate-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid rgba(184, 149, 106, 0.16);
}

.ai-translate-pane.result {
  border-right: 0;
  background:
    radial-gradient(
      circle at 20% 0%,
      rgba(184, 149, 106, 0.08),
      transparent 34%
    ),
    rgba(255, 252, 247, 0.48);
}

.ai-translate-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 3.25rem;
  padding: 0.15rem 1.45rem 0;
  color: var(--text-heading);
  font-family: var(--font-ui);
  font-size: 15.5px;
  font-weight: 850;
}

.ai-translate-toolbar button {
  padding: 0.36rem 0.68rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.7);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-size: var(--text-xs);
  font-weight: 800;
}

.ai-translate-toolbar button:hover {
  border-color: rgba(184, 149, 106, 0.36);
  color: var(--primary-hover);
  background: var(--primary-light);
  transform: translateY(-1px);
}

.ai-translate-textarea {
  flex: 1;
  min-height: 0;
  width: 100%;
  padding: 1.05rem 1.45rem;
  border: 0;
  outline: none;
  resize: none;
  color: var(--text-reading);
  background: transparent;
  font-family: "SF Pro Rounded", var(--font-ui);
  font-size: 14.5px;
  font-weight: 650;
  line-height: 1.62;
}

.ai-translate-textarea::placeholder {
  color: var(--text-faint);
  font-weight: 750;
}

.ai-translate-foot {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.85rem;
  padding: 1rem 1.45rem 1.2rem;
  color: var(--text-muted);
  font-size: 14.5px;
  font-weight: 650;
}

.ai-translate-primary {
  min-width: 6.2rem;
  height: 2.55rem;
  border: 0;
  border-radius: 999px;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  font-weight: 850;
  box-shadow: 0 12px 26px rgba(184, 149, 106, 0.28);
}

.ai-translate-primary:hover:not(:disabled) {
  transform: translateY(-1px);
  color: #fff;
  box-shadow: 0 14px 30px rgba(184, 149, 106, 0.34);
}

.ai-translate-primary:disabled {
  cursor: not-allowed;
  opacity: 0.5;
  box-shadow: none;
}

.ai-translate-result {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 1.05rem 1.45rem;
}

.ai-translate-result p {
  margin: 0;
  color: var(--text-reading);
  font-family: "SF Pro Rounded", var(--font-ui);
  font-size: 14.5px;
  font-weight: 650;
  line-height: 1.62;
  white-space: pre-wrap;
  word-break: break-word;
}

.ai-translate-placeholder {
  color: var(--text-faint) !important;
  font-size: 14.5px !important;
  font-weight: 750 !important;
}

.ai-translate-error {
  display: inline-block;
  padding: 0.72rem 0.85rem;
  border: 1px solid rgba(199, 91, 91, 0.18);
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger) !important;
  font-size: 14.5px !important;
  font-weight: 700 !important;
}

.ai-translate-divider {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 0.85rem;
  padding: 0.85rem 1.45rem 1.2rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
}

.ai-translate-divider::before,
.ai-translate-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: rgba(184, 149, 106, 0.16);
}

.agent-sidebar-wrap {
  flex-shrink: 0;
  min-width: 0;
  min-height: 0;
}

.agent-sidebar-wrap :deep(.sidebar) {
  width: 100%;
  height: 100%;
}

.parallel-panel-left-locked {
  position: relative;
  pointer-events: none;
  user-select: none;
  filter: grayscale(0.12);
  opacity: 0.58;
}

.parallel-panel-left-locked::after {
  content: "多需求隔离串行中，左侧区域暂不可操作";
  position: absolute;
  inset: 0;
  z-index: 80;
  width: 91%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  border: 1px dashed rgba(184, 149, 106, 0.28);
  background:
    repeating-linear-gradient(
      -45deg,
      rgba(184, 149, 106, 0.055),
      rgba(184, 149, 106, 0.055) 10px,
      rgba(255, 255, 255, 0.18) 10px,
      rgba(255, 255, 255, 0.18) 20px
    ),
    rgba(250, 246, 239, 0.54);
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 850;
  text-align: center;
  backdrop-filter: blur(1.5px);
  pointer-events: auto;
  cursor: pointer;
}

.agent-sidebar-wrap.parallel-panel-left-locked::after {
  align-items: flex-start;
  padding-top: 5.5rem;
}

.chat-main.parallel-panel-left-locked::after {
  border-left: 1px solid rgba(184, 149, 106, 0.18);
  border-right: 1px solid rgba(184, 149, 106, 0.18);
}

.agent-sidebar-resizer {
  flex-shrink: 0;
  width: 5px;
  margin-left: -5px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  position: relative;
  z-index: 4;
}

.agent-sidebar-resizer::after {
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

.agent-sidebar-resizer:hover::after,
.agent-sidebar-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
  transform: scaleY(1);
}

@media (max-height: 499px) {
  .agent-layout {
    min-height: 380px;
  }
}

.chat-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  position: relative;
  background:
    radial-gradient(
      ellipse 80% 50% at 50% 0%,
      rgba(255, 255, 255, 0.5),
      transparent 70%
    ),
    var(--bg-base);
}

.cover-chatContextBar {
  height: 51px;
}

.chat-content-shell {
  flex: 1;
  display: flex;
  min-height: 0;
  min-width: 0;
}

/* .chat-panel :deep(.project-context-bar) {
  padding-right: 3rem;
} */

.chat-main {
  position: relative;
  flex: 1;
  container-name: chat-main;
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  width: 100%;
  margin: 0 auto;
}

.project-side-panel {
  --project-side-panel-width: 0px;
  position: relative;
  flex: 0 0 var(--project-side-panel-width);
  width: var(--project-side-panel-width);
  min-width: 0;
  border-left: 1px solid transparent;
  /* 侧栏底色：只比主会话深一档的暖调，用于区分主会话；色调很淡，柔和不压重 */
  background: color-mix(in srgb, var(--bg-deep) 22%, var(--surface));
  /* overflow: hidden; */
  opacity: 0;
  pointer-events: none;
  transition:
    flex-basis 0.24s ease,
    width 0.24s ease,
    opacity 0.18s ease,
    border-color 0.18s ease;
}

.project-side-panel.open {
  border-left-color: var(--border);
  opacity: 1;
  pointer-events: auto;
}

.project-side-panel.resizing {
  transition:
    opacity 0.18s ease,
    border-color 0.18s ease;
}

.project-side-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  /* left: -4px; */
  z-index: 3;
  width: 5px;
  cursor: col-resize;
  touch-action: none;
}

.project-side-resizer::after {
  content: "";
  position: absolute;
  top: 0;
  left: -1px;
  width: 2px;
  height: 100%;
  border-radius: 999px;
  background: transparent;
  transition:
    background 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.16s var(--ease-out);
}

.project-side-resizer:hover::after,
.project-side-resizer:active::after,
.project-side-panel.resizing .project-side-resizer::after {
  background: rgba(184, 149, 106, 0.78);
  transform: scaleY(1);
}

.project-side-panel-inner {
  container: project-side-panel-inner / inline-size;
  display: flex;
  flex-direction: column;
  gap: 0;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 100%;
  padding: 0;
}

@container project-side-panel-inner (max-width: 30rem) {
  .project-side-panel-inner :deep(.reasoning-switcher) {
    display: none;
  }
}
@container project-side-panel-inner (max-width: 26rem) {
  .project-side-panel-inner :deep(.token-usage) {
    display: none;
  }
}
@container project-side-panel-inner (max-width: 19rem) {
  .project-side-panel-inner :deep(.context-usage) {
    display: none;
  }
}

.parallel-demand-panel {
  flex: 0 0 0;
  width: 0;
  min-width: 0;
  overflow: hidden;
  opacity: 0;
  pointer-events: none;
  /* border-left: 1px solid transparent; */
  background:
    radial-gradient(
      circle at 18% 8%,
      rgba(184, 149, 106, 0.12),
      transparent 28%
    ),
    linear-gradient(
      180deg,
      rgba(255, 253, 249, 0.94),
      rgba(247, 242, 235, 0.88)
    );
  transition:
    flex-basis 0.24s ease,
    width 0.24s ease,
    opacity 0.18s ease;
  z-index: 299;
}

.parallel-demand-panel.open {
  flex-basis: min(44rem, 50vw);
  width: min(44rem, 50vw);
  opacity: 1;
  pointer-events: auto;
  border-left-color: rgba(184, 149, 106, 0.18);
  box-shadow: inset 1px 0 0 rgba(255, 255, 255, 0.68);
}

.parallel-demand-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 38rem;
  box-sizing: border-box;
}

.parallel-requirement-detail {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  padding: 1rem;
  overflow: hidden;
}

.parallel-requirement-detail-empty {
  margin: auto;
  max-width: 18rem;
  color: var(--text-muted);
  font-size: 14.5px;
  font-weight: 750;
  line-height: 1.6;
  text-align: center;
}

.parallel-requirement-content-card {
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
  padding: 1.05rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 1.1rem;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.96),
    rgba(255, 252, 247, 0.9)
  );
  box-shadow:
    0 14px 36px rgba(91, 63, 37, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
}

.parallel-requirement-content-card p {
  margin: 0 0 0.5rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 850;
}

.parallel-requirement-content-card h3 {
  margin: 0;
  color: var(--text);
  font-size: 16px;
  font-weight: 850;
}

.parallel-requirement-content-card textarea {
  min-height: 9rem;
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 0.8rem 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 0.68rem;
  outline: none;
  background: #fff;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 14px;
  font-weight: 650;
  line-height: 1.55;
}

.parallel-requirement-content-card textarea:focus {
  border-color: rgba(184, 149, 106, 0.48);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.12);
}

.parallel-requirement-content-card textarea::placeholder {
  color: var(--text-faint);
  font-weight: 750;
}

.parallel-requirement-save-btn {
  align-self: flex-end;
  min-width: 4.8rem;
  height: 2.15rem;
  padding: 0 0.9rem;
  border: 0;
  border-radius: 999px;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 8px 18px rgba(184, 149, 106, 0.24);
  font-size: 13px;
  font-weight: 850;
}

.parallel-requirement-save-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  color: #fff;
}

.parallel-requirement-save-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  box-shadow: none;
}

.parallel-demand-tabs {
  flex-shrink: 0;
  display: inline-flex;
  align-self: center;
  gap: 0.25rem;
  margin: 0;
  padding: 0.22rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  box-shadow: var(--shadow-raised-sm);
}

.parallel-demand-tabs button {
  min-width: 5.8rem;
  height: 2rem;
  padding: 0 0.85rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 13px;
  font-weight: 850;
}

.parallel-demand-tabs button:hover {
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.08);
  transform: none;
}

.parallel-demand-tabs button.active {
  color: var(--text);
  background: #fff;
  box-shadow: 0 4px 12px rgba(91, 63, 37, 0.1);
}

.parallel-demand-inner {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(16rem, 0.92fr) minmax(20rem, 1.35fr);
  gap: 1.15rem;
  min-height: 0;
  padding: 1.25rem;
  box-sizing: border-box;
}

.parallel-demand-groups {
  min-height: 0;
  overflow-y: auto;
  padding: 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 1.15rem;
  background: rgba(255, 255, 255, 0.56);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.72),
    0 10px 26px rgba(91, 63, 37, 0.04);
}

.parallel-demand-add-group {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.parallel-demand-add-group input,
.parallel-demand-add-item input,
.parallel-demand-search {
  min-width: 0;
  flex: 1;
  height: 2.35rem;
  box-sizing: border-box;
  padding: 0 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.78rem;
  background: rgba(255, 255, 255, 0.92);
  color: var(--text);
  font-size: 13px;
  font-weight: 720;
  outline: none;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.78);
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    background 0.16s ease;
}

.parallel-demand-add-group input:focus,
.parallel-demand-add-item input:focus,
.parallel-demand-search:focus {
  border-color: rgba(184, 149, 106, 0.42);
  background: #fff;
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.1);
}

.parallel-demand-search {
  width: 100%;
  margin: 0 0 0.9rem;
}

.parallel-demand-add-group button,
.parallel-demand-add-item button {
  flex-shrink: 0;
  height: 2.35rem;
  padding: 0 0.82rem;
  border: 0;
  border-radius: 0.78rem;
  background: linear-gradient(145deg, #d9bf96 0%, #bd9868 100%);
  color: #fff;
  box-shadow: 0 8px 18px rgba(184, 149, 106, 0.2);
  font-size: 12.5px;
  font-weight: 880;
}

.parallel-demand-add-group button:disabled,
.parallel-demand-add-item button:disabled {
  cursor: not-allowed;
  opacity: 0.48;
}

.parallel-demand-empty,
.parallel-demand-error,
.parallel-demand-saving {
  margin: 0.5rem 0 1rem;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 750;
  text-align: center;
}

.parallel-demand-error {
  color: var(--danger);
}

.parallel-demand-group {
  margin-bottom: 1.35rem;
}

.parallel-demand-group h3,
.parallel-demand-items {
  background: #d8d8d8;
}

.parallel-demand-group h3 {
  margin: 0 0 0.8rem;
  padding: 1rem 1.35rem;
  color: #111;
  font-size: 15px;
  font-weight: 850;
}

.parallel-demand-items {
  width: 76%;
  margin: 0 auto;
  padding: 0.95rem 1.4rem;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.86rem;
}

.parallel-demand-item-row {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  align-self: stretch;
  min-width: 0;
  padding: 0.12rem 0.2rem;
  border-radius: 0.35rem;
  cursor: pointer;
}

.parallel-demand-item-row.active {
  background: rgba(255, 255, 255, 0.58);
}

.parallel-demand-item-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.08rem;
  border: 0;
  padding: 0.12rem 0.25rem;
  border-radius: 0.3rem;
  background: transparent;
  color: #111;
  box-shadow: none;
  font-size: 14.5px;
  font-weight: 800;
  text-align: left;
  overflow: hidden;
  cursor: auto;
}
.parallel-demand-item-title:hover {
  box-shadow: none;
}

.parallel-demand-item-title span,
.parallel-demand-item-branch {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.parallel-demand-item-branch {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 850;
}

.parallel-demand-item-row.active .parallel-demand-item-title {
  color: var(--primary-hover);
}

.parallel-demand-item-edit {
  flex: 1;
  min-width: 0;
  height: 1.9rem;
  box-sizing: border-box;
  padding: 0 0.45rem;
  border: 1px solid rgba(184, 149, 106, 0.34);
  border-radius: 0.38rem;
  background: #fff;
  color: var(--text);
  font-size: 14px;
  font-weight: 800;
  outline: none;
}

.parallel-demand-item-action {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.45rem;
  height: 1.45rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.35);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 12.5px;
  font-weight: 900;
  line-height: 1;
  opacity: 0;
}

.parallel-demand-item-row:hover .parallel-demand-item-action,
.parallel-demand-item-row:focus-within .parallel-demand-item-action {
  opacity: 1;
}

.parallel-demand-item-action:hover {
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
}

.parallel-demand-item-action.danger:hover {
  background: rgba(199, 91, 91, 0.12);
  color: var(--danger);
}

.parallel-demand-add-item {
  display: flex;
  gap: 0.42rem;
  width: 100%;
  padding-top: 0.2rem;
}

.parallel-demand-items button:hover {
  color: var(--primary-hover);
  transform: none;
}

.parallel-demand-item-action.danger:hover {
  color: var(--danger);
}

.parallel-sub-chat-empty {
  flex: 1;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 1.8rem;
  color: var(--text-muted);
  font-size: 14.5px;
  font-weight: 750;
}

.parallel-sub-chat-composer {
  flex-shrink: 0;
  margin: 0.15rem 0.35rem 0;
  padding: 0.65rem 0.7rem;
  border-top: 1px solid rgba(158, 142, 122, 0.12);
}

.parallel-sub-chat-composer textarea {
  width: 100%;
  height: 5.1rem;
  resize: none;
  outline: none;
  box-sizing: border-box;
  padding: 0.82rem 0.95rem;
  border: 1px solid var(--border);
  border-radius: 0.78rem;
  background: #fff;
  color: var(--text);
  box-shadow: var(--shadow-raised-sm);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
}

.parallel-sub-chat-composer textarea::placeholder {
  color: var(--text-faint);
}

.parallel-sub-chat-tools {
  display: flex;
  align-items: center;
  gap: 0.32rem;
  padding-top: 0.45rem;
}

.parallel-tool-icon,
.parallel-token-chip,
.parallel-trust-btn {
  display: inline-flex;
  align-items: center;
  height: 1.62rem;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 999px;
  background: #fff;
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  font-size: 11px;
  font-weight: 850;
}

.parallel-tool-icon {
  justify-content: center;
  width: 1.62rem;
}

.parallel-trust-btn {
  padding: 0 0.62rem;
  color: var(--primary-hover);
}

.parallel-token-chip {
  padding: 0 0.62rem;
}

.parallel-status-dot {
  margin-left: auto;
  width: 0.72rem;
  height: 0.72rem;
  border: 2px solid rgba(184, 149, 106, 0.2);
  border-radius: 999px;
}

.parallel-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.15rem;
  height: 2.15rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: #e5d2bb;
  color: #fff;
  box-shadow: 0 8px 20px rgba(184, 149, 106, 0.22);
}

.parallel-send-btn svg {
  width: 1rem;
  height: 1rem;
}

.project-side-tabs-head {
  position: relative;
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.45rem;
  /* 标题条与侧栏底色连成一体，靠下边框分栏；保留轻微呼吸感，避免贴死 */
  padding: 0.5rem 0.6rem;
  border-bottom: 1px solid var(--border);
  background: transparent;
}

.project-side-tabs {
  position: relative;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.32rem;
  min-height: 2.36rem;
  padding: 0;
  /* border: 1px solid rgba(184, 149, 106, 0.14); */
  /* border-radius: 16px; */
  /* background: linear-gradient(180deg, rgba(255, 255, 255, 0.84), rgba(249, 246, 240, 0.58)), radial-gradient(circle at 18% 0%, rgba(184, 149, 106, 0.12), transparent 38%); */
  /* box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.86), inset 0 -1px 0 rgba(91, 63, 37, 0.04), 0 8px 22px rgba(91, 63, 37, 0.04); */
  /* backdrop-filter: blur(10px); */
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-snap-type: x proximity;
  scrollbar-width: none;
  -webkit-mask-image: linear-gradient(
    90deg,
    transparent 0,
    #000 0.5rem,
    #000 calc(100% - 0.5rem),
    transparent 100%
  );
  mask-image: linear-gradient(
    90deg,
    transparent 0,
    #000 0.5rem,
    #000 calc(100% - 0.5rem),
    transparent 100%
  );
}

.project-side-tabs::-webkit-scrollbar {
  display: none;
}

.project-side-tab {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  height: 2rem;
  min-width: 0;
  border: 1px solid transparent;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.7);
  color: var(--text-secondary);
  scroll-snap-align: start;
  /* 标签本身可拖拽排序：屏蔽文字选中，避免按住标题时变成拖文字而不是拖标签 */
  user-select: none;
  -webkit-user-select: none;
  transition:
    background-color 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    color 0.16s ease;
}

.project-side-tab button:hover {
  box-shadow: none;
}

.project-side-tab.active {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  box-shadow: 0 2px 8px rgba(91, 63, 37, 0.08);
}

.project-side-tab:not(.active):hover {
  border-color: var(--border);
  background: var(--surface-raised);
  color: var(--text);
  box-shadow: 0 2px 6px rgba(91, 63, 37, 0.06);
}

/* 拖拽排序：拖动中的标签半透明，落点位置画一条竖线指示插入点。
   注意指线不能放在标签外侧（负偏移）：标签条是 overflow-x:auto，外侧会被裁掉。 */
.project-side-tab.dragging {
  opacity: 0.45;
}

.project-side-tab.drop-before::before,
.project-side-tab.drop-after::after {
  content: "";
  position: absolute;
  top: 0.1rem;
  bottom: 0.1rem;
  width: 2px;
  border-radius: 2px;
  background: var(--primary);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.16);
  pointer-events: none;
}

.project-side-tab.drop-before::before {
  left: 0;
}

.project-side-tab.drop-after::after {
  right: 0;
}

/* 标签右键菜单（Teleport 到 body，坐标取鼠标位置） */
.project-side-tab-menu-fade-enter-active,
.project-side-tab-menu-fade-leave-active {
  transition:
    opacity 0.12s ease,
    transform 0.12s ease;
}

.project-side-tab-menu-fade-enter-from,
.project-side-tab-menu-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px) scale(0.98);
}

.project-side-tab-context-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2599;
  background: transparent;
}

.project-side-tab-context-menu {
  position: fixed;
  z-index: 2600;
  min-width: 208px;
  max-width: 208px;
  padding: 6px;
  border: 1px solid rgba(60, 64, 67, 0.16);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow:
    0 8px 24px rgba(60, 64, 67, 0.16),
    0 2px 6px rgba(60, 64, 67, 0.08);
  backdrop-filter: blur(18px);
  -webkit-app-region: no-drag;
}

.project-side-tab-context-item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #202124;
  box-shadow: none;
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  text-align: left;
}

.project-side-tab-context-item:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  transform: none;
}

.project-side-tab-context-item:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}

.project-side-tab-context-divider {
  height: 1px;
  margin: 5px 8px;
  background: rgba(60, 64, 67, 0.12);
}

/* 「删除全部 tab」是破坏性更强的一项，单独用危险色区分。 */
.project-side-tab-context-item.is-danger {
  color: #d93025;
}

.project-side-tab-context-item.is-danger:hover:not(:disabled) {
  background: rgba(217, 48, 37, 0.1);
  color: #c5221f;
}

.project-side-tab-main,
.project-side-tab-edit,
.project-side-tab-close,
.project-side-add-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  box-shadow: none;
  color: inherit;
}

.project-side-tab-main {
  gap: 0.36rem;
  height: 100%;
  max-width: 9.2rem;
  padding: 0 0.5rem;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 700;
}

.project-side-tab-main:focus-visible,
.project-side-tab-edit:focus-visible,
.project-side-tab-close:focus-visible,
.project-side-add-tab:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.34);
  outline-offset: 2px;
}

.project-side-tab-main span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-side-tab-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
}

.project-side-tab-icon svg {
  width: 0.9rem;
  height: 0.9rem;
}

.project-side-tab.active .project-side-tab-icon {
  color: var(--primary-hover);
}

.project-side-tab-input {
  width: 8rem;
  height: 1.55rem;
  margin-left: 0.35rem;
  padding: 0 0.42rem;
  border: 1px solid var(--primary-ring);
  border-radius: 8px;
  background: var(--surface-raised);
  color: var(--text);
  font-size: 13px;
  font-weight: 700;
  outline: none;
  /* 父级标签为拖拽禁用了文本选中，重命名输入框要显式恢复，否则无法选择文字 */
  user-select: text;
  -webkit-user-select: text;
}

.project-side-tab-edit,
.project-side-tab-close {
  width: 1.45rem;
  height: 1.45rem;
  margin: 0 0.1rem 0 -0.16rem;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 14.5px;
  opacity: 0.72;
  padding: 0;
}

.project-side-tab-edit svg,
.project-side-tab-close svg {
  width: 0.78rem;
  height: 0.78rem;
}

.project-side-tab-edit:hover,
.project-side-tab-close:hover,
.project-side-add-tab:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
  opacity: 1;
  transform: none;
}

.project-side-add-tab.disabled,
.project-side-add-tab.disabled:hover {
  cursor: not-allowed;
  opacity: 0.48;
  background: rgba(244, 239, 232, 0.82);
  color: var(--text-faint);
  transform: none;
}

.project-side-add-wrap {
  position: relative;
}

.project-side-add-tab {
  width: 1.8rem;
  height: 1.8rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-secondary);
  font-size: 17.5px;
  font-weight: 600;
}

.project-side-tab-menu {
  position: absolute;
  top: calc(100% + 0.45rem);
  right: 0;
  z-index: 6;
  min-width: 8.5rem;
  padding: 0.35rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 34px rgba(91, 63, 37, 0.14);
}

.project-side-tab-menu button {
  display: flex;
  align-items: center;
  gap: 0.48rem;
  width: 100%;
  padding: 0.52rem 0.6rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  box-shadow: none;
}

.project-side-tab-menu button:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.project-side-menu-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.15rem;
  height: 1.15rem;
  color: var(--primary);
}

.project-side-menu-icon svg {
  width: 1rem;
  height: 1rem;
}

.file-viewer-menu-icon {
  color: #47775a;
}

.file-viewer-empty-option-icon {
  background: rgba(74, 120, 91, 0.12);
  color: #47775a;
}

.file-viewer-empty-option-icon svg {
  width: 1rem;
  height: 1rem;
}

.code-editor-empty-option-icon {
  background: rgba(63, 111, 89, 0.12);
  color: #3f6f59;
}

.code-editor-empty-option-icon svg {
  width: 1rem;
  height: 1rem;
}

.project-side-tab-panel {
  flex: 1;
  min-height: 0;
  overflow: auto;
  /* 通栏贴边：侧栏内容四周不留整圈内边距 */
  padding: 0;
}

.file-viewer-tab-panel {
  overflow: hidden;
}

/* 工具类面板（浏览器/文件预览/代码编辑器）同样贴边：不留整圈内距 */
.browser-tab-panel,
.code-editor-tab-panel,
.file-viewer-tab-panel {
  padding: 0;
}

/* 面板内部同样不留缝：内部标题/工具栏与内容区直接相邻，靠分隔线分区。
   .file-viewer-panel 就是本面板根元素（class 合并到同一元素），且还被资源弹窗复用，
   因此这里用更高特异性的组合选择器只在侧栏内收敛间距，不影响资源弹窗。
   （代码编辑器 / 终端为侧栏专属组件，已在各自组件内处理）。 */
.project-side-tab-panel.file-viewer-tab-panel {
  gap: 0;
  padding: 5px;
}

.file-viewer-tab-panel :deep(.file-viewer-header) {
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
}

.file-viewer-tab-panel :deep(.file-viewer-stage) {
  border: 0;
  border-radius: 0;
}

.file-viewer-tab-panel :deep(.file-viewer-file-icon) {
  border-radius: 10px;
}

.browser-tab-panel {
  display: flex;
  flex-direction: column;
  gap: 0;
  overflow: hidden;
}

.code-editor-tab-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.browser-tab-panel .browser-toolbar,
.browser-tab-panel .browser-webview-wrap {
  border-radius: 0;
}

.code-editor-tab-panel > .code-editor-panel {
  flex: 1;
  min-height: 0;
}

.browser-toolbar {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: auto auto auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.32rem;
  min-height: 2.35rem;
  padding: 0.22rem 0.3rem;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.browser-nav-tooltip-wrap {
  display: inline-flex;
  width: 1.9rem;
  height: 1.9rem;
}

.browser-nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.browser-nav-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}

.browser-nav-btn:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  transform: none;
}

.browser-nav-btn:disabled {
  cursor: not-allowed;
  opacity: 0.36;
}

.browser-aspect-wrap,
.browser-more-wrap {
  position: relative;
}

.browser-aspect-btn.active,
.browser-aspect-btn:hover:not(:disabled),
.browser-more-btn.active,
.browser-more-btn:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
}

.browser-aspect-menu {
  position: absolute;
  top: calc(100% + 0.42rem);
  left: 0;
  z-index: 20;
  width: 20rem;
  padding: 0.36rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 34px rgba(91, 63, 37, 0.13);
  backdrop-filter: blur(14px);
  max-height: 460px;
  overflow-y: auto;
}

.browser-aspect-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  width: 100%;
  min-height: 2.1rem;
  padding: 0.38rem 0.55rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.browser-aspect-menu-item:hover,
.browser-aspect-menu-item.active {
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  transform: none;
}

.browser-aspect-menu-label {
  min-width: 0;
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 850;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.browser-aspect-menu-meta {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 800;
}

.browser-more-menu {
  position: absolute;
  top: calc(100% + 0.42rem);
  right: 0;
  z-index: 20;
  min-width: 10.8rem;
  padding: 0.36rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 34px rgba(91, 63, 37, 0.13);
  backdrop-filter: blur(14px);
}

.browser-more-menu-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  min-height: 2.2rem;
  padding: 0.42rem 0.58rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 12.5px;
  font-weight: 850;
  text-align: left;
  white-space: nowrap;
}

.browser-more-menu-item:hover {
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
  transform: none;
}

.browser-more-menu-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
  color: var(--primary);
}

.browser-more-menu-icon svg {
  width: 0.95rem;
  height: 0.95rem;
}

.browser-toolbar input {
  min-width: 0;
  height: 1.9rem;
  padding: 0 0.68rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  outline: none;
  background: var(--surface);
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 720;
}

.browser-toolbar input:focus {
  border-color: rgba(184, 149, 106, 0.42);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.1);
}

.browser-webview-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: #fff;
  box-shadow: none;
}

.browser-webview-control-indicator {
  position: absolute;
  left: 12px;
  top: 12px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  padding: 0.32rem 0.56rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  color: var(--primary-hover);
  box-shadow: 0 8px 20px rgba(91, 63, 37, 0.12);
  pointer-events: none;
  backdrop-filter: blur(10px);
}

.browser-webview-control-arrow {
  font-size: 14.5px;
  font-weight: 900;
  line-height: 1;
  animation: browser-webview-control-pulse 1.1s ease-in-out infinite;
}

.browser-webview-control-text {
  font-size: 12px;
  font-weight: 850;
  letter-spacing: 0.02em;
}

.browser-webview {
  display: flex;
  width: 100%;
  height: 100%;
}

.project-side-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.project-side-empty-card {
  width: min(100%, 20rem);
  padding: 1.15rem;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface-raised);
  box-shadow: 0 10px 26px rgba(91, 63, 37, 0.06);
  text-align: center;
}

.project-side-empty-card h3 {
  margin: 0;
  color: var(--text);
  font-size: 16px;
  line-height: 1.35;
}

.project-side-empty-card p:not(.project-side-eyebrow) {
  margin: 0.45rem 0 0;
  color: var(--text-secondary);
  font-size: 13.5px;
  line-height: 1.55;
}

.project-side-empty-actions {
  display: grid;
  grid-template-columns: 1fr;
  gap: 0.62rem;
  margin-top: 1rem;
}

.project-side-empty-option {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  width: 100%;
  min-width: 0;
  padding: 0.72rem 0.76rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-raised);
  color: var(--text);
  text-align: left;
  box-shadow: 0 4px 12px rgba(91, 63, 37, 0.05);
}

.project-side-empty-option:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  transform: none;
}

.project-side-empty-option span:last-child {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.14rem;
}

.project-side-empty-option strong {
  font-size: 14px;
  line-height: 1.25;
}

.project-side-empty-option small {
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-side-empty-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 10px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 16px;
  font-weight: 800;
}

.side-chat-tab-panel,
.parallel-sub-chat {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.72rem;
  padding: 0 0.5rem;
  /* border: 1px solid rgba(184, 149, 106, 0.16); */
  border-radius: 1.15rem;
  /* background: linear-gradient(180deg, rgba(255, 253, 249, 0.96), rgba(248, 242, 233, 0.9)); */
  /* box-shadow: 0 18px 42px rgba(91, 63, 37, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.78); */
  overflow: hidden;
  flex: auto;
}

/* 侧边栏子会话：通栏贴边 + 硬朗直角，靠分隔线分区，与主会话用底色区分
   （.parallel-sub-chat 是多需求并行面板里的子会话，不使用该贴边样式） */
.side-chat-tab-panel:not(.parallel-sub-chat) {
  gap: 0;
  padding: 0;
  border-radius: 0;
  /* 透出侧栏自身底色，与主会话形成整体色差 */
  background: transparent;
}

.side-chat-tab-panel:not(.parallel-sub-chat) > .side-chat-placeholder-head {
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.side-chat-tab-panel:not(.parallel-sub-chat) .side-chat-messages {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.side-chat-tab-panel:not(.parallel-sub-chat) .side-chat-message {
  border-radius: 10px;
  background: var(--surface-raised);
  box-shadow: 0 4px 14px rgba(91, 63, 37, 0.05);
}

/* 子会话消息气泡：与侧栏整体柔和的圆角保持一致 */
.side-chat-tab-panel:not(.parallel-sub-chat)
  .side-chat-message-list
  :deep(.message) {
  border-radius: 10px;
  box-shadow: 0 4px 14px rgba(91, 63, 37, 0.05);
}

.side-chat-tab-panel:not(.parallel-sub-chat)
  .side-chat-message-list
  :deep(.message.user) {
  box-shadow: 0 4px 14px rgba(91, 63, 37, 0.06);
}

.side-chat-tab-panel:not(.parallel-sub-chat)
  > .composer-wrap.side-chat-composer-wrap {
  background: transparent;
}

/* 输入区分隔线由 resizer 承担，避免与 composer 上边框形成双线 */
.side-chat-tab-panel:not(.parallel-sub-chat)
  > .composer-resizer.side-chat-composer-resizer {
  border-top-color: var(--border);
  background: transparent;
}

/* CLI 模式下子会话面板：终端占满中间区域（不额外包一层 messages 容器） */
.side-cli-panel > .cli-agent-panel {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0.5rem;
  max-width: none;
  margin: 0;
  background: transparent;
}
.side-cli-panel > .composer-resizer.side-chat-composer-resizer {
  flex-shrink: 0;
}
.side-cli-panel > .composer-wrap.side-chat-composer-wrap {
  flex-shrink: 0;
}

.side-chat-placeholder-head,
.side-chat-placeholder-body,
.parallel-sub-chat-head {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: none;
}

.side-chat-placeholder-head,
.parallel-sub-chat-head {
  display: grid;
  /* 列数交给 auto-flow 处理：普通子会话头部现在是 标签/标题/刷新/归档/沉淀 5 个，
     写死 4 列会把最后一个挤到第二行。auto-flow: column 让每列都由内容决定宽度，
     标题列用 minmax(0, 1fr) 显式撑开，避免长标题把按钮顶出可视区。 */
  grid-auto-flow: column;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 0.45rem 0.65rem;
  min-width: 0;
  padding: 0.82rem 0.9rem;
}

.side-chat-placeholder-label {
  flex: 0 0 auto;
  padding: 0.18rem 0.5rem;
  border: 1px solid var(--primary-ring);
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 11.5px;
  font-weight: 850;
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.side-chat-placeholder-head h3,
.parallel-sub-chat-head h3 {
  min-width: 0;
  margin: 0;
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 900;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.side-chat-placeholder-body {
  flex: 1;
  padding: 0.95rem 1rem;
  color: var(--text-secondary);
  font-size: 14px;
  line-height: 1.65;
}

.side-chat-placeholder-body p {
  margin: 0 0 0.45rem;
}

.side-chat-messages,
.parallel-sub-chat-messages {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  overflow: auto;
  padding: 0.85rem;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--surface-raised);
  box-shadow: none;
}

.side-chat-message {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.75rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.7);
  box-shadow: var(--shadow-raised-sm);
}

.side-chat-message.user {
  align-self: flex-end;
  max-width: 88%;
  background: var(--primary-light);
  border-color: rgba(184, 149, 106, 0.24);
}

.side-chat-message.assistant {
  align-self: stretch;
}

.side-chat-message-list {
  /* min-height: 100%; */
}

.side-chat-message-list :deep(.messages) {
  width: 100%;
  max-width: 100%;
  min-height: 100%;
  padding: 0;
}

.side-chat-message-list :deep(.message-content) {
  font-family: "SF Pro Rounded", var(--font-ui);
  font-size: var(--text-lg);
  font-weight: 600;
  line-height: 1.65;
  letter-spacing: 0.006em;
}

.side-chat-message-list :deep(.empty-chat) {
  color: var(--text-faint);
  font-size: 14.5px;
  font-style: normal;
  font-weight: 780;
}

.side-chat-loading-text {
  margin: 0;
  color: var(--text-faint);
  font-size: 14px;
}

.side-chat-error {
  margin: 0;
  flex-shrink: 0;
}

.side-chat-composer-wrap {
  min-height: 0;
}

/* 子会话输入区：贴边、去掉主会话的居中留白与弥散底色 */
.side-chat-composer-wrap.side-chat-composer-wrap :deep(.composer) {
  padding: 0.5rem 0.5rem 0.45rem;
  background: transparent;
}

.side-chat-composer-wrap.side-chat-composer-wrap :deep(.composer-box),
.side-chat-composer-wrap.side-chat-composer-wrap :deep(.composer-toolbar),
/* 常用提示词 / 分支这一行同样要贴边，否则面板宽于 740px 时它会被 margin:auto 居中 */
.side-chat-composer-wrap.side-chat-composer-wrap :deep(.composer-branch-bar),
.side-chat-composer-wrap.side-chat-composer-wrap :deep(.slash-command-menu),
.side-chat-composer-wrap.side-chat-composer-wrap :deep(.git-commit-panel) {
  max-width: none;
  width: 100%;
}

.side-chat-composer-wrap.side-chat-composer-wrap :deep(.composer-box) {
  border-radius: 10px;
  border-color: var(--border);
  background: var(--surface-raised);
}

.side-chat-composer-wrap.side-chat-composer-wrap
  :deep(.composer-box:focus-within) {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px var(--primary-light);
}

.project-side-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.project-side-eyebrow {
  margin: 0 0 0.25rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.project-side-header h3 {
  margin: 0;
  color: var(--text);
  font-size: 15.5px;
  line-height: 1.35;
}

.project-side-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  padding: 0;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-muted);
  line-height: 1;
}

.project-side-close:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.project-side-close svg {
  width: 1rem;
  height: 1rem;
}

.project-side-section {
  padding: 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.62);
}

.project-side-label {
  display: block;
  margin-bottom: 0.35rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}

.project-side-path {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.45;
  word-break: break-all;
}

.project-side-actions {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.project-side-action-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text-secondary);
  font-weight: 700;
  text-align: left;
  box-shadow: var(--shadow-raised-sm);
}

.project-side-action-btn:hover {
  border-color: rgba(184, 149, 106, 0.36);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.composer-resizer {
  flex-shrink: 0;
  height: 5px;
  /* margin-bottom: -5px; */
  cursor: row-resize;
  touch-action: none;
  background: transparent;
  position: relative;
  z-index: 12;
  border-top: 1px solid rgba(158, 142, 122, 0.12);
}

/*
  主会话「沉淀技术文档」图标：独立定位在会话消息区右下角，
  排在「回到顶部 / 回到底部 / 小工具」这一列浮动按钮的**正下方**，是右侧最下面那一个操作按钮
  （上面三个已整体上移一档给它让位）。
  为什么单独定位而不是跟着消息流走：它要停在一个稳定的可视位置（不随滚动跑掉），
  并且不能影响消息列表的高度计算与虚拟滚动的锚点。
  底距与整列最下方对齐（1rem），这样它与上方小工具入口之间只留按钮自身的间隙，不会重叠。
*/
.session-tech-doc-btn {
  position: absolute;
  right: 1rem;
  bottom: 1rem;
  z-index: 22;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  -webkit-app-region: no-drag;
  transition:
    color 0.16s ease,
    border-color 0.16s ease,
    background 0.16s ease;
}

.session-tech-doc-btn:hover:not(:disabled) {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
  transform: translateY(-1px);
}

.session-tech-doc-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.session-tech-doc-btn svg {
  width: 1rem;
  height: 1rem;
}

/*
  会话区「截图翻译」按钮：这一列浮动按钮的最上方（在音乐按钮之上）。
  与「回到顶部 / 回到底部 / 音乐」保持同一尺寸（2rem 圆形）、同一套描边与投影，
  只靠图标区分功能，避免在浮动列里出现视觉违和。
  点击行为不在样式层处理：与主进程 ⌘⇧S 快捷键共用 handleScreenshotTranslate()。
*/
/*
  这一列的「滚动截屏」「截图翻译」「划词翻译」三个按钮共用同一套外观：
  尺寸（2rem 正圆）、描边、投影、悬浮态都一致，只靠图标区分功能。
  写在一起而不是复制一份样式，是为了避免以后调其中一个时另一个不跟着变。
*/
.session-scroll-capture-btn,
.session-screenshot-btn,
.session-select-translate-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  -webkit-app-region: no-drag;
  transition:
    color 0.16s ease,
    border-color 0.16s ease,
    background 0.16s ease;
}

.session-scroll-capture-btn:hover,
.session-screenshot-btn:hover,
.session-select-translate-btn:hover {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
  transform: translateY(-1px);
}

/*
  图标尺寸单独放大到 1.25rem（这一列其它按钮是 1rem）：
  按钮本体仍是 2rem 正圆不变，只让图标在圆内占得更满。
  注意这里必须显式加大宽度/高度，而**不是**给 svg 加 transform: scale() ——
  图标是在 16×16 viewBox 内绘制、由 CSS 缩放的矢量，改 width/height 就是等比重绘，
  放大后描边（stroke-width 1.35）会一起按比例变粗，与其它图标观感一致；
  用 scale() 则会把描边也整体放大后重新采样，边缘发虚。
  16px→20px 之后，图形最外缘距按钮内边仍有约 5px 余量，不会顶到描边。
*/
.session-scroll-capture-btn svg,
.session-screenshot-btn svg,
.session-select-translate-btn svg {
  width: 1.25rem;
  height: 1.25rem;
}

/*
  会话区背景音乐按钮：接在右侧浮动按钮列里，位于「截图翻译」之下（原设计稿红框处那一档）。
  与「回到顶部 / 回到底部」保持同一尺寸（2rem 圆形）与同一套描边/投影。

  播放态刻意与「音乐详情页」表头那枚圆形指示盘同构：
  留缺口的弧线顺时针匀速转 + 中间四根波纹各自不同相位缓动；
  悬浮时波纹让位给暂停图标（这一枚按钮单击就是暂停），圆环照旧在转。
  两处共用同一套几何（36×36 viewBox、同样的虚线节奏、1.9s 一圈），
  所以从浮动列点开曲库时，看到的是同一枚东西，而不是换了个图标。
  只把尺寸压到 1.6rem：这一列按钮本体只有 2rem，圆环再大就顶到描边了。

  注意：这一列容器上挂了 @click.stop，因此按钮的 click / dblclick 都在容器内处理。
*/
.session-music-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  -webkit-app-region: no-drag;
  transition:
    color 0.3s ease,
    border-color 0.3s ease,
    background 0.3s ease,
    box-shadow 0.3s ease;
}

/*
  播放态的圆形指示盘：与「音乐详情页」表头那枚同构。
    · 外圈 —— 留缺口的虚线弧，1.9s 顺时针一圈；
    · 中间 —— 四根波纹，各自不同时长/延时做 scaleY 缓动，模拟音乐在响。
  两处用同一份几何（36×36 viewBox、同样的 dasharray 节奏、同样的转速），
  从浮动列点开曲库时看到的是同一枚东西，而不是「换了个图标」。

  为什么换掉原来的「金色实心圆 + 白色暂停条」：
  实心金圆是一个「状态徽标」，给不出信息量 —— 停了/在放只差一个颜色；
  而转动的圆环 + 起伏的波纹本身就是「正在出声」的动势，静止态则一眼是静止的。
  而且曲库表头已经有这一枚图形，浮动列用同一枚，两处语义才对得上。

  尺寸只取 1.6rem：按钮本体 2rem，圆环再大就会顶到描边。
  底色用一层很淡的暖色径向渐变（不是实心填充），让圆环与波纹有依托，
  又不至于在白色浮动列里变成一颗突兀的深色圆。
*/
.session-music-disc {
  position: relative;
  display: grid;
  place-items: center;
  width: 1.6rem;
  height: 1.6rem;
  border-radius: 50%;
  color: var(--primary-hover);
  background: radial-gradient(
    circle at 50% 45%,
    rgba(184, 149, 106, 0.2),
    rgba(184, 149, 106, 0.07) 62%,
    transparent 74%
  );
}

/* 外圈旋转层：旋转中心必须在 viewBox 圆心，否则圆环会绕着左上角甩 */
.session-music-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  transform-origin: 50% 50%;
  animation: session-music-spin 1.9s linear infinite;
}

@keyframes session-music-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.session-music-wave {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 1px;
  pointer-events: none;
  transition: opacity 0.18s var(--ease-out);
}

.session-music-wave i {
  display: block;
  /* 1.2px：按曲库那枚（37.6px 圆、1.6px 条）等比缩到 25.6px 的宽度 */
  width: 1.2px;
  height: 38%;
  border-radius: 999px;
  background: currentColor;
  transform-origin: center;
  opacity: 0.9;
  animation: session-music-wave 1.15s ease-in-out infinite;
}

.session-music-wave i:nth-child(2) {
  animation-duration: 0.86s;
  animation-delay: 0.12s;
}

.session-music-wave i:nth-child(3) {
  animation-duration: 1.32s;
  animation-delay: 0.24s;
}

.session-music-wave i:nth-child(4) {
  animation-duration: 0.98s;
  animation-delay: 0.36s;
}

@keyframes session-music-wave {
  0%,
  100% {
    transform: scaleY(0.34);
  }
  50% {
    transform: scaleY(1);
  }
}

/*
  悬浮时浮出的暂停图标（这张唱片单击就是暂停）。
  白垫 0.88rem：按曲库那枚等比缩下来的尺寸（曲库 2.35rem 圆配 1.3rem 白垫，
  比例 0.553；这里 1.6rem 圆 → 0.885rem）。这样内圈虚线弧（直径约 1.1rem）
  仍露在白垫外面继续转，同时足以盖住中间那四根波纹（高约 0.61rem），
  图标周围不会有一圈不停起伏的竖条。
  白垫带 0.9 的透明度而不是纯白：波纹仍以极淡的影透出来，看得出音乐没停。

  显隐用 opacity + scale 过渡而不是 display 切换：
  display 没法过渡，鼠标一进一出会「啪」地闪一下。
*/
.session-music-pause {
  position: absolute;
  /*
    inset: 0 + margin: auto 居中：不靠 grid 对齐来摆绝对定位子元素
    （不同引擎对「绝对定位的 grid 子项静态位置」实现细节有差），
    也不占用 transform —— transform 要留给浮出时的 scale。
  */
  inset: 0;
  margin: auto;
  display: grid;
  place-items: center;
  width: 0.88rem;
  height: 0.88rem;
  border-radius: 50%;
  background: rgba(255, 253, 249, 0.9);
  color: var(--primary-hover);
  opacity: 0;
  transform: scale(1);
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-out);
}

/* 0.48rem：同样是曲库那枚（0.7rem 图标 / 2.35rem 圆 → 0.298）等比下来的。 */
.session-music-pause svg {
  width: 0.48rem;
  height: 0.48rem;
}

.session-music-btn:hover {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
  transform: translateY(-1px);
}

/*
  播放态：按钮仍是白底 + 暖色描边（与同一列的其它按钮同一套外观），
  区别交给圆内的指示盘去说 —— 转动的圆环本身就足够「显眼」，
  不必再把整颗按钮刷成实心暖色。
*/
.session-music-btn.playing {
  border-color: rgba(184, 149, 106, 0.46);
  background: #fffdf9;
  color: var(--primary-hover);
  box-shadow:
    var(--shadow-raised-sm),
    0 8px 18px rgba(184, 149, 106, 0.2);
}

.session-music-btn.playing:hover {
  border-color: rgba(184, 149, 106, 0.62);
  /* 只提亮、不动位置：位移交给下面共用的 :hover 规则，避免两条规则打架 */
  background: #fff;
  box-shadow:
    var(--shadow-raised-sm),
    0 12px 22px rgba(184, 149, 106, 0.26);
}

/* 悬浮：波纹让位给暂停图标，圆环照旧在转（「还在放」与「点一下能停」同时成立） */
.session-music-btn.playing:hover .session-music-wave,
.session-music-btn.playing:focus-visible .session-music-wave {
  opacity: 0;
}

.session-music-btn.playing:hover .session-music-pause,
.session-music-btn.playing:focus-visible .session-music-pause {
  opacity: 1;
  transform: scale(1);
}

.session-music-btn.loading {
  color: var(--primary-hover);
  animation: session-music-pulse 1s ease-in-out infinite;
}

/*
  只作用于按钮的直接子 svg（播放三角）。
  不能写成 `.session-music-btn svg`：那会把圆环与暂停图标一起钉成 1rem，
  两层图形的比例关系就全乱了。
*/
.session-music-btn > svg {
  position: relative;
  z-index: 1;
  width: 1rem;
  height: 1rem;
}

/* 播放器元素已随全局单例移到应用根部（App.vue），这里不再承载 <audio>。 */

@keyframes session-music-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.55;
  }
}

/*
  尊重系统「减弱动态效果」：圆环与波纹都不再动。
  此时指示盘退化成一张静态图形（留缺口的圆 + 几根等高的竖条），
  仍能读出「正在播放」，只是不再有动势。
*/
@media (prefers-reduced-motion: reduce) {
  .session-music-ring,
  .session-music-wave i,
  .session-music-btn.loading {
    animation: none;
  }
}

.composer-resizer::after {
  content: "";
  position: absolute;
  width: 100%;
  height: 2px;
  border-radius: 999px;
  background: transparent;
  transition:
    background 0.16s var(--ease-out),
    box-shadow 0.16s var(--ease-out),
    transform 0.16s var(--ease-out);
  top: -1px;
}

.composer-resizer:hover::after,
.composer-resizer:active::after {
  background: rgba(184, 149, 106, 0.78);
  transform: scaleX(1);
}

.composer-wrap {
  flex-shrink: 0;
  min-height: 168px;
  position: relative;
  overflow: visible;
  display: flex;
  flex-direction: column;
  z-index: 15;
}

/*
  slash 指令弹窗（.slash-command-menu）与 Git 提交面板（.git-commit-panel）都是
  从输入区向上浮出、盖在会话区上的浮层，但它们挂在 `.composer-wrap` 里面；
  而 `.composer-wrap` 本身带了 `z-index: 15`，已经是一个独立的层叠上下文，
  于是弹窗内部再大的 z-index 也只能在这 15 之内比较。
  会话区右下角那一列浮动按钮是 `.composer-wrap` 的兄弟节点、且直接参与
  `.chat-main` 的层叠（`.messages-tool-dock` 18 / `.chat-scroll-buttons` 21 /
  `.session-tech-doc-btn` 22），层级都比 15 高 —— 结果就是弹窗右侧上沿被按钮组压住，
  看起来像「按钮组浮在 slash 弹窗之上」。
  修法：只在弹窗真正打开时（`:has` 命中，v-if 关闭时 DOM 里根本没有该节点）
  把输入区整体抬到按钮列之上；关闭状态仍保持原来的 15，不影响其它布局与浮层
  （后续的业务弹层 z-index 均 ≥ 180，仍远高于这里）。
*/
.chat-main > .composer-wrap:has(:deep(.slash-command-menu)),
.chat-main > .composer-wrap:has(:deep(.git-commit-panel)) {
  z-index: 30;
}

.composer-wrap :deep(.composer) {
  height: 100%;
  min-height: 0;
}

.chat-messages-wrap {
  position: relative;
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 0;
}

.messages-container {
  /* position: relative; */
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding-right: 0;
}

/*
  小工具入口：这一列浮动操作按钮（回到顶部 / 回到底部 / 小工具）原本最下面一个是小工具，
  现在「沉淀技术文档」要占最下面的位置，所以把这一列整体**上移一档**。
  注意这里的定位方式：元素是 `position: absolute` + **`bottom` 定位**（top 为 auto），
  按 CSS 规则此时元素边框盒的底边只由 `bottom + margin-bottom` 决定（margin-top 对垂直位置无效），
  所以上移必须改 `bottom`，改负 margin-top 只会白改（实测按钮位置完全不动）。
  上移量：让「小工具」底边落在沉淀图标顶边之上约 0.55rem 处，保持同一套间距节奏。
*/
.messages-tool-dock {
  position: absolute;
  right: 0rem;
  bottom: 2.55rem;
  z-index: 18;
  /* display: inline-flex; */
  /* align-items: center; */
  /* gap: 0.35rem; */
  /* float: right; */
  margin: -3.2rem 1rem 1rem 0;
  padding-left: 0.4rem;
  -webkit-app-region: no-drag;
}

.chat-scroll-buttons {
  position: absolute;
  right: 1rem;
  bottom: 6.2rem;
  z-index: 21;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  -webkit-app-region: no-drag;
}

.chat-scroll-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  transition:
    color 0.16s ease,
    border-color 0.16s ease,
    background 0.16s ease;
}

.chat-scroll-btn:hover {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
  transform: translateY(-1px);
}

.chat-scroll-btn svg {
  width: 1rem;
  height: 1rem;
}

.messages-tool-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.95rem;
  height: 1.95rem;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  padding: 0;
}

.messages-tool-trigger svg {
  width: 1rem;
  height: 1rem;
  transform: translate(0.07rem, 0.05rem);
}

.messages-tool-dock:hover .messages-tool-trigger,
.messages-tool-dock:focus-within .messages-tool-trigger {
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
}

.messages-tool-menu {
  position: absolute;
  right: calc(100% + 0.35rem);
  bottom: 0;
  min-width: 12rem;
  padding: 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.58rem;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-raised);
  opacity: 0;
  pointer-events: none;
  transform: translateX(0.35rem);
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.messages-tool-menu::after {
  content: "";
  position: absolute;
  top: -0.35rem;
  right: -0.75rem;
  bottom: 0;
  width: 0.85rem;
  background: transparent;
}

.messages-tool-dock:hover .messages-tool-menu,
.messages-tool-dock:focus-within .messages-tool-menu {
  opacity: 1;
  pointer-events: auto;
  transform: translateX(0);
}

.messages-tool-menu button {
  width: 100%;
  padding: 0.4rem 0.62rem;
  border: 0;
  border-radius: 0.42rem;
  background: transparent;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 850;
  white-space: nowrap;
  box-shadow: none;
  text-align: left;
}

.messages-tool-menu button:hover {
  background: rgba(184, 149, 106, 0.12);
  transform: none;
}

.messages-container .main-chat-poster-source {
  min-height: 100%;
}

.main-session-loading-overlay {
  position: absolute;
  inset: 0;
  z-index: 16;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 2rem;
  background:
    linear-gradient(
      180deg,
      rgba(255, 253, 249, 0.88),
      rgba(249, 244, 237, 0.84)
    ),
    radial-gradient(
      circle at 50% 30%,
      rgba(255, 255, 255, 0.82),
      transparent 48%
    );
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}

.main-session-loading-overlay::before {
  content: "";
  position: absolute;
  inset: 1.2rem;
  /* border: 1px solid rgba(184, 149, 106, 0.13); */
  border-radius: 1.35rem;
  background:
    repeating-linear-gradient(
      90deg,
      rgba(184, 149, 106, 0.028) 0 1px,
      transparent 1px 48px
    ),
    rgba(255, 255, 255, 0.22);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.64);
  pointer-events: none;
}

.main-session-loading-card {
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-columns: auto minmax(10rem, 15rem);
  gap: 0.95rem 1rem;
  align-items: center;
  width: min(28rem, 88%);
  padding: 1.25rem 1.3rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 1.15rem;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.86),
    rgba(250, 246, 239, 0.76)
  );
  box-shadow:
    0 20px 54px rgba(91, 63, 37, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.main-session-loading-mark {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3.15rem;
  height: 3.15rem;
  border: 1px solid rgba(184, 149, 106, 0.26);
  border-radius: 1rem;
  background: linear-gradient(145deg, #fff8ec, #ead7bd);
  box-shadow:
    0 10px 24px rgba(184, 149, 106, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.main-session-loading-mark::before,
.main-session-loading-mark::after {
  content: "";
  position: absolute;
  border-radius: 999px;
}

.main-session-loading-mark::before {
  width: 1.45rem;
  height: 1.45rem;
  border: 2px solid rgba(184, 149, 106, 0.22);
  border-top-color: var(--primary);
  animation: main-session-loading-spin 0.9s linear infinite;
}

.main-session-loading-mark::after {
  width: 0.48rem;
  height: 0.48rem;
  background: var(--primary);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.12);
}

.main-session-loading-mark-dot {
  position: absolute;
  right: 0.48rem;
  top: 0.48rem;
  width: 0.34rem;
  height: 0.34rem;
  border-radius: 999px;
  background: #fffdf9;
  box-shadow: 0 0 10px rgba(184, 149, 106, 0.42);
}

.main-session-loading-copy {
  min-width: 0;
}

.main-session-loading-copy p {
  margin: 0 0 0.2rem;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 850;
}

.main-session-loading-copy h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 17px;
  font-weight: 900;
  letter-spacing: 0.01em;
}

.main-session-loading-skeleton {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  gap: 0.48rem;
  padding-top: 0.15rem;
}

.main-session-loading-skeleton .line {
  position: relative;
  overflow: hidden;
  height: 0.55rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
}

.main-session-loading-skeleton .line::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(255, 255, 255, 0.68),
    transparent
  );
  transform: translateX(-100%);
  animation: main-session-skeleton-shimmer 1.45s ease-in-out infinite;
}

.main-session-loading-skeleton .title {
  width: 46%;
}

.main-session-loading-skeleton .short {
  width: 68%;
}

.main-session-loading-skeleton .long {
  width: 88%;
}

.main-session-loading-skeleton .medium {
  width: 58%;
}

.main-session-loading-fade-enter-active,
.main-session-loading-fade-leave-active {
  transition: opacity 0.22s ease;
}

.main-session-loading-fade-enter-from,
.main-session-loading-fade-leave-to {
  opacity: 0;
}

@keyframes main-session-loading-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes browser-webview-control-pulse {
  0%,
  100% {
    opacity: 0.55;
    transform: translateX(0);
  }
  50% {
    opacity: 1;
    transform: translateX(4px);
  }
}

@keyframes main-session-skeleton-shimmer {
  100% {
    transform: translateX(100%);
  }
}

.messages-container .messages {
  padding: 1.35rem var(--content-gutter) 2rem;
  display: flex;
  flex-direction: column;
  gap: 1.1rem;
  width: 100%;
  max-width: var(--content-max-width);
  min-height: 20rem;
  margin: 0 auto;
}

.main-chat-message-list :deep(.message-content) {
  font-family: "SF Pro Rounded", var(--font-ui);
  font-size: var(--text-lg);
  font-weight: 600;
  letter-spacing: 0.006em;
}

.empty-chat {
  margin: auto;
  font-family: var(--font-reading);
  color: var(--text-muted);
  font-size: var(--text-lg);
  font-style: italic;
  letter-spacing: 0.02em;
}

.message {
  position: relative;
  padding: 0.85rem 1.1rem;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  transition:
    box-shadow var(--transition-normal),
    transform var(--transition-fast);
}

.message.user {
  align-self: flex-end;
  width: fit-content;
  max-width: min(80%, 42rem);
  background: linear-gradient(145deg, #faf6ef 0%, #f5ede2 100%);
  border-color: rgba(184, 149, 106, 0.25);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-reading);
}

.message.assistant {
  align-self: flex-start;
  width: fit-content;
  max-width: min(100%, 800px);
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-reading);
}

.message-role {
  font-family: var(--font-ui);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-faint);
  margin-bottom: 0.4rem;
}

.message.user .message-role {
  color: var(--text-muted);
}

.message-content {
  font-family: var(--font-reading);
  font-size: var(--text-lg);
  line-height: 1.65;
  letter-spacing: 0.012em;
  color: var(--text-reading);
}

.message-time {
  margin-top: 0.4rem;
  padding-right: 4.2rem;
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
  color: var(--text-faint);
}

.message-hover-actions {
  position: absolute;
  right: 0.65rem;
  bottom: 0.55rem;
  z-index: 3;
  display: flex;
  opacity: 0;
  transform: translateY(-2px);
  pointer-events: none;
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}

.message:hover .message-hover-actions,
.message:focus-within .message-hover-actions {
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

.message-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.24rem 0.52rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
  box-shadow: var(--shadow-raised-sm);
}

.message-copy-btn:hover:not(:disabled) {
  color: var(--primary-hover);
  background: var(--surface);
  border-color: rgba(184, 149, 106, 0.36);
}

.message-copy-btn svg {
  width: 0.78rem;
  height: 0.78rem;
}

.loading-msg {
  position: relative;
  border-color: rgba(184, 149, 106, 0.32);
  background: linear-gradient(145deg, #fdfbf7 0%, #f8f0e6 100%);
  box-shadow:
    var(--shadow-raised-sm),
    inset 0 1px 0 rgba(255, 255, 255, 0.8);
  animation:
    loading-enter 0.35s var(--ease-out),
    loading-glow 2.4s ease-in-out 0.35s infinite;
}

.loading-body {
  display: flex;
  align-items: center;
  gap: 0.65rem;
}

.loading-dots {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  flex-shrink: 0;
}

.loading-dots span {
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
  background: linear-gradient(145deg, #d4b896, var(--primary));
  box-shadow: 0 1px 3px rgba(184, 149, 106, 0.4);
  animation: loading-dot-bounce 1.2s ease-in-out infinite;
}

.loading-dots span:nth-child(1) {
  animation-delay: 0s;
}
.loading-dots span:nth-child(2) {
  animation-delay: 0.15s;
}
.loading-dots span:nth-child(3) {
  animation-delay: 0.3s;
}

.loading-text {
  font-family: var(--font-ui);
  font-size: 14px;
  font-weight: 500;
  font-style: italic;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  animation: loading-text-pulse 2s ease-in-out infinite;
}

.live-content {
  opacity: 0.92;
}

@keyframes loading-enter {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes loading-glow {
  0%,
  100% {
    box-shadow:
      var(--shadow-raised-sm),
      inset 0 1px 0 rgba(255, 255, 255, 0.8),
      0 0 0 rgba(184, 149, 106, 0);
  }
  50% {
    box-shadow:
      var(--shadow-raised-sm),
      inset 0 1px 0 rgba(255, 255, 255, 0.8),
      0 0 18px rgba(184, 149, 106, 0.22);
  }
}

@keyframes loading-dot-bounce {
  0%,
  60%,
  100% {
    transform: translateY(0);
    opacity: 0.45;
  }
  30% {
    transform: translateY(-5px);
    opacity: 1;
  }
}

@keyframes loading-text-pulse {
  0%,
  100% {
    opacity: 0.65;
  }
  50% {
    opacity: 1;
  }
}

.error-bar {
  padding: 0.55rem 1.35rem;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13.5px;
  font-weight: 500;
  border-top: 1px solid rgba(199, 91, 91, 0.2);
  display: flex;
  justify-content: space-between;
}
.error-bar .error-bar-close {
  padding: 0 0.5rem;
}

.approval-overlay {
  position: fixed;
  inset: 0;
  z-index: 180;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(6px);
}

.approval-modal {
  width: min(520px, 92vw);
  padding: 1.35rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}

.approval-modal h2 {
  margin: 0 0 0.65rem;
  font-size: var(--text-2xl);
  color: var(--text-heading);
}

.approval-message {
  margin: 0 0 0.85rem;
  color: var(--text-secondary);
  line-height: 1.55;
}

.approval-queue-hint {
  margin: 0 0 0.6rem;
  padding: 0.4rem 0.6rem;
  border-radius: var(--radius-md);
  background: rgba(201, 169, 122, 0.12);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.approval-input {
  max-height: 180px;
  margin: 0 0 1rem;
  padding: 0.75rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.52);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.5;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.approval-modal .modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.55rem;
}

.approval-allow-btn {
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 50%, #a68458 100%);
  color: #fff;
  border: none;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.18s var(--ease-out);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.side-chat-refresh-btn,
.side-chat-archive-btn,
.side-chat-tech-doc-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.32rem;
  height: 2rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.86);
  color: var(--text-muted);
  box-shadow: 0 2px 8px rgba(91, 63, 37, 0.05);
  font-size: 12px;
  font-weight: 850;
}

.side-chat-refresh-btn {
  margin-left: auto;
  width: 2rem;
  padding: 0;
}

.side-chat-archive-btn {
  min-width: 4.1rem;
  padding: 0 0.7rem;
}

/* 子会话沉淀：与「刷新 / 归档」同一条图标按钮规格（正方形、无文字） */
.side-chat-tech-doc-btn {
  width: 2rem;
  padding: 0;
}

.side-chat-refresh-btn svg,
.side-chat-archive-btn svg,
.side-chat-tech-doc-btn svg {
  width: 0.88rem;
  height: 0.88rem;
}

.side-chat-refresh-btn:hover:not(:disabled),
.side-chat-archive-btn:hover:not(:disabled),
.side-chat-tech-doc-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(255, 252, 247, 0.96);
  color: var(--primary-hover);
  transform: none;
}

.side-chat-refresh-btn:disabled,
.side-chat-archive-btn:disabled,
.side-chat-tech-doc-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.archived-delete-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 2450;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.34);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
}

/* 智能 CR 执行中切换项目的确认弹窗 */
.code-review-switch-confirm-overlay {
  position: fixed;
  inset: 0;
  /* 必须高于 CR 弹窗（3700）与其规则层（3800），否则会被 CR 弹窗遮挡。 */
  z-index: 3900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.34);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
}

.code-review-switch-confirm-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.code-review-switch-confirm-modal {
  position: relative;
  width: min(27rem, calc(100vw - 3rem));
  padding: 1.65rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 1.35rem;
  background:
    radial-gradient(
      circle at 18% 0%,
      rgba(184, 149, 106, 0.16),
      transparent 36%
    ),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(250, 244, 235, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(91, 63, 37, 0.24);
  text-align: center;
}

.code-review-switch-confirm-close {
  position: absolute;
  top: 0.82rem;
  right: 0.82rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.code-review-switch-confirm-close:hover {
  background: rgba(184, 149, 106, 0.18);
  color: var(--text);
  transform: none;
}

.code-review-switch-confirm-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.35rem;
  height: 4.35rem;
  margin: 0.25rem auto 0.95rem;
  border-radius: 1.45rem;
  background: linear-gradient(145deg, #fff7eb 0%, #ead7bd 100%);
  color: var(--primary-hover);
  box-shadow:
    0 16px 34px rgba(184, 149, 106, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.code-review-switch-confirm-icon svg {
  width: 2.15rem;
  height: 2.15rem;
}

.code-review-switch-confirm-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--primary-hover);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.code-review-switch-confirm-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 20px;
  font-weight: 900;
  line-height: 1.4;
}

.code-review-switch-confirm-desc {
  margin: 0.65rem auto 0;
  max-width: 22rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.55;
}

.code-review-switch-confirm-actions {
  display: flex;
  justify-content: center;
  gap: 0.72rem;
  margin-top: 1.15rem;
}

.code-review-switch-confirm-secondary,
.code-review-switch-confirm-primary {
  min-width: 7.2rem;
  height: 2.55rem;
  padding: 0 1.05rem;
  border-radius: 999px;
  font-weight: 900;
}

.code-review-switch-confirm-secondary {
  border: 1px solid rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
}

.code-review-switch-confirm-primary {
  border: 0;
  background: linear-gradient(145deg, #d5b98e 0%, #b8956a 55%, #9d7b50 100%);
  color: #fff;
  box-shadow: 0 14px 28px rgba(184, 149, 106, 0.28);
}

.code-review-switch-confirm-secondary:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.code-review-switch-confirm-primary:hover {
  color: #fff;
  transform: translateY(-2px);
  box-shadow: 0 18px 34px rgba(184, 149, 106, 0.34);
}

.archived-delete-confirm-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.archived-delete-confirm-modal {
  position: relative;
  width: min(27rem, calc(100vw - 3rem));
  padding: 1.65rem;
  overflow: hidden;
  border: 1px solid rgba(199, 91, 91, 0.2);
  border-radius: 1.35rem;
  background:
    radial-gradient(circle at 18% 0%, rgba(199, 91, 91, 0.13), transparent 36%),
    linear-gradient(
      145deg,
      rgba(255, 253, 249, 0.98),
      rgba(255, 244, 241, 0.96)
    );
  box-shadow:
    var(--shadow-float),
    0 28px 80px rgba(120, 48, 48, 0.22);
  text-align: center;
}

.archived-delete-confirm-close {
  position: absolute;
  top: 0.82rem;
  right: 0.82rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0 0 0.08rem;
  border: 0;
  border-radius: 999px;
  background: rgba(199, 91, 91, 0.08);
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.archived-delete-confirm-close:hover {
  background: rgba(199, 91, 91, 0.14);
  color: var(--text);
  transform: none;
}

.archived-delete-confirm-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.35rem;
  height: 4.35rem;
  margin: 0.25rem auto 0.95rem;
  border-radius: 1.45rem;
  background: linear-gradient(145deg, #ffe9e5 0%, #f3b7ad 100%);
  color: var(--danger);
  box-shadow:
    0 16px 34px rgba(199, 91, 91, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.archived-delete-confirm-icon svg {
  width: 2.15rem;
  height: 2.15rem;
}

.archived-delete-confirm-eyebrow {
  margin: 0 0 0.35rem;
  color: var(--danger);
  font-size: 12.5px;
  font-weight: 900;
  letter-spacing: 0.08em;
}

.archived-delete-confirm-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 20px;
  font-weight: 900;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.archived-delete-confirm-desc {
  margin: 0.65rem auto 0.9rem;
  max-width: 22rem;
  color: var(--text-muted);
  font-size: 14px;
  font-weight: 700;
  line-height: 1.55;
}

.archived-delete-confirm-meta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.42rem;
  max-width: 100%;
  padding: 0.48rem 0.72rem;
  border: 1px solid rgba(199, 91, 91, 0.14);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: #9b6b66;
  font-size: 12px;
  font-weight: 850;
}

.archived-delete-confirm-actions {
  display: flex;
  justify-content: center;
  gap: 0.72rem;
  margin-top: 1.15rem;
}

.archived-delete-confirm-secondary,
.archived-delete-confirm-primary {
  min-width: 7.2rem;
  height: 2.55rem;
  padding: 0 1.05rem;
  border-radius: 999px;
  font-weight: 900;
}

.archived-delete-confirm-secondary {
  border: 1px solid rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.78);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
}

.archived-delete-confirm-primary {
  border: 0;
  background: linear-gradient(145deg, #e57f73 0%, #c75b5b 56%, #a84242 100%);
  color: #fff;
  box-shadow: 0 14px 28px rgba(199, 91, 91, 0.28);
}

.archived-delete-confirm-secondary:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.archived-delete-confirm-primary:hover {
  color: #fff;
  transform: translateY(-2px);
  box-shadow: 0 18px 34px rgba(199, 91, 91, 0.34);
}

/* Archived sessions follows the main chat's quiet, reading-first visual language. */
.archived-sessions-overlay {
  position: fixed;
  inset: 0;
  z-index: 1500;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: clamp(1rem, 3vw, 2.75rem);
  background: rgba(36, 32, 28, 0.34);
  backdrop-filter: blur(14px) saturate(0.82);
  -webkit-backdrop-filter: blur(14px) saturate(0.82);
}

.archived-sessions-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.archived-sessions-modal {
  display: flex;
  flex-direction: column;
  width: min(92rem, calc(100vw - 2rem));
  height: min(58rem, calc(100vh - 2rem));
  overflow: hidden;
  border: 1px solid rgba(115, 101, 85, 0.2);
  border-radius: 16px;
  background: #fbfaf8;
  box-shadow:
    0 32px 90px rgba(34, 29, 24, 0.25),
    0 3px 12px rgba(34, 29, 24, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
}

.archived-sessions-head,
.archived-preview-head,
.archived-list-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
}

.archived-sessions-head {
  flex-shrink: 0;
  min-height: 4.75rem;
  padding: 0.9rem 1.35rem 0.9rem 1.5rem;
  border-bottom-color: rgba(115, 101, 85, 0.13);
  background: rgba(255, 255, 255, 0.82);
}

.archived-head-title {
  flex-shrink: 0;
  min-width: 0;
  max-width: 32%;
}

/* 项目名过长时省略，避免把搜索框挤成一条缝。 */
.archived-head-title h2 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 搜索框放在标题与关闭按钮之间，占满中间剩余空间（对齐用户给的红色标注区域）。 */
.archived-search {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  margin: 0 1.25rem 0 1.5rem;
  min-width: 8rem;
}

.archived-search-icon {
  position: absolute;
  left: 0.7rem;
  display: inline-flex;
  width: 0.95rem;
  height: 0.95rem;
  color: #a09990;
  pointer-events: none;
}

.archived-search-icon svg {
  width: 100%;
  height: 100%;
}

.archived-search-input {
  width: 100%;
  min-height: 2.4rem;
  padding: 0 2.15rem 0 2.15rem;
  border: 1px solid rgba(115, 101, 85, 0.17);
  border-radius: 9px;
  background: #f6f4f1;
  color: #302c28;
  font-size: 12.5px;
  font-weight: 620;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;
}

.archived-search-input::placeholder {
  color: #a8a099;
  font-weight: 580;
}

.archived-search-input:focus {
  outline: none;
  border-color: rgba(157, 123, 80, 0.46);
  background: #fff;
  box-shadow: 0 0 0 3px rgba(157, 123, 80, 0.11);
}

.archived-search-clear {
  position: absolute;
  right: 0.42rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.3rem;
  height: 1.3rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: #9b938b;
  font-size: 15px;
  line-height: 1;
  transition:
    background-color 0.16s ease,
    color 0.16s ease;
}

.archived-search-clear:hover {
  background: #eae6e1;
  color: #4a443e;
}

.archived-search-spinner {
  position: absolute;
  right: 2.15rem;
  width: 0.78rem;
  height: 0.78rem;
  border: 1.6px solid rgba(157, 123, 80, 0.28);
  border-top-color: #9d7b50;
  border-radius: 50%;
  animation: archived-search-spin 0.7s linear infinite;
}

@keyframes archived-search-spin {
  to {
    transform: rotate(360deg);
  }
}

.archived-sessions-head p,
.archived-preview-head p {
  margin: 0 0 0.22rem;
  color: #8b8177;
  font-size: 11px;
  font-weight: 780;
}

.archived-sessions-head h2,
.archived-preview-head h3 {
  margin: 0;
  color: #302c28;
  font-size: 17.5px;
  font-weight: 850;
  line-height: 1.3;
}

.archived-close-btn {
  flex-shrink: 0;
  width: 2.15rem;
  height: 2.15rem;
  border: 1px solid transparent;
  background: #f3f1ee;
  color: #81786f;
  font-size: 20.5px;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    color 0.16s ease;
  padding: 0;
}

.archived-close-btn:hover {
  border-color: rgba(115, 101, 85, 0.14);
  background: #ebe8e3;
  color: #302c28;
}

.archived-error {
  margin: 0.65rem 1rem 0;
  border-radius: 8px;
}

.archived-sessions-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(20rem, 27vw, 25rem) minmax(0, 1fr);
  gap: 0;
  padding: 0;
  background: #fbfaf8;
}

.archived-sessions-list,
.archived-session-preview {
  min-height: 0;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.archived-sessions-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  padding: 0;
  border-right: 1px solid rgba(115, 101, 85, 0.13);
  background: #f6f4f1;
}

.archived-list-toolbar {
  flex-shrink: 0;
  min-height: 3.55rem;
  padding: 0.75rem 0.9rem 0.7rem 1rem;
  border-bottom: 1px solid rgba(115, 101, 85, 0.1);
  color: #6f675f;
  font-size: 12.5px;
  font-weight: 720;
}

.archived-list-toolbar > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.archived-list-toolbar button,
.archived-restore-btn {
  min-height: 2rem;
  padding: 0 0.72rem;
  border-color: rgba(115, 101, 85, 0.17);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.76);
  color: #625a53;
  font-size: 11.5px;
  font-weight: 760;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}

.archived-list-toolbar button:hover:not(:disabled) {
  border-color: rgba(115, 101, 85, 0.26);
  background: #fff;
  color: #302c28;
  box-shadow: 0 3px 9px rgba(46, 39, 32, 0.06);
}

.archived-restore-btn {
  min-width: 5rem;
  border-color: rgba(157, 123, 80, 0.32);
  background: #9d7b50;
  color: #fff;
  box-shadow: 0 6px 14px rgba(111, 82, 48, 0.16);
}

.archived-restore-btn:hover:not(:disabled) {
  border-color: #8f6e48;
  background: #8f6e48;
  color: #fff;
  box-shadow: 0 8px 18px rgba(111, 82, 48, 0.22);
}

.archived-restore-btn:disabled {
  border-color: rgba(115, 101, 85, 0.1);
  background: #ebe8e3;
  color: #a49c94;
}

.archived-session-groups-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.38rem;
  padding: 0.65rem;
  scrollbar-gutter: stable;
}

.archived-session-groups-scroll::-webkit-scrollbar,
.archived-preview-messages::-webkit-scrollbar {
  width: 10px;
}

.archived-session-groups-scroll::-webkit-scrollbar-thumb,
.archived-preview-messages::-webkit-scrollbar-thumb {
  border: 3px solid transparent;
  border-radius: 999px;
  background: rgba(115, 101, 85, 0.2);
  background-clip: padding-box;
}

.archived-session-group {
  flex: 0 0 auto;
  overflow: hidden;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;
}

.archived-session-group.open {
  border-color: rgba(115, 101, 85, 0.13);
  background: rgba(255, 255, 255, 0.58);
  box-shadow: 0 4px 14px rgba(46, 39, 32, 0.035);
}

.archived-group-head {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  width: 100%;
  min-height: 2.65rem;
  gap: 0.42rem;
  padding: 0.55rem 0.65rem;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #5f5851;
  box-shadow: none;
  text-align: left;
}

.archived-group-head:hover {
  background: rgba(255, 255, 255, 0.82);
  color: #302c28;
}

.archived-session-group.open .archived-group-head {
  border-bottom: 1px solid rgba(115, 101, 85, 0.09);
  border-radius: 7px 7px 0 0;
  background: rgba(255, 255, 255, 0.72);
}

.archived-group-chevron {
  width: 1rem;
  height: 1rem;
  color: #aaa198;
  font-size: 16px;
}

.archived-session-group.open .archived-group-chevron {
  color: #9d7b50;
  transform: rotate(90deg);
}

.archived-group-title {
  color: #39342f;
  font-size: 13px;
  font-weight: 780;
}

.archived-group-count {
  color: #968d84;
  font-size: 11px;
  font-weight: 690;
}

.archived-group-panel {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 0.2s ease,
    opacity 0.18s ease;
}

.archived-session-group.open .archived-group-panel {
  grid-template-rows: 1fr;
  opacity: 1;
}

.archived-group-panel-inner {
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  padding: 0 0.4rem;
}

.archived-session-group.open .archived-group-panel-inner {
  padding: 0.38rem;
}

.archived-session-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  gap: 0.16rem;
  min-height: 4.4rem;
  padding: 0.65rem 2.25rem 0.65rem 0.72rem;
  border-color: transparent;
  border-radius: 7px;
  background: transparent;
  color: #625b54;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;
}

.archived-session-card:hover {
  border-color: rgba(115, 101, 85, 0.11);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 3px 10px rgba(46, 39, 32, 0.035);
}

.archived-session-card.active {
  border-color: rgba(157, 123, 80, 0.24);
  background: #fff;
  box-shadow:
    inset 3px 0 0 #b8956a,
    0 5px 16px rgba(46, 39, 32, 0.07);
}

.archived-main-card {
  background: rgba(255, 255, 255, 0.34);
}

.archived-child-card {
  margin-left: 0.9rem;
  width: calc(100% - 0.9rem);
  background: transparent;
}

.archived-child-branch {
  left: -0.58rem;
  top: -0.34rem;
  width: 0.48rem;
  height: 1.05rem;
  border-color: rgba(115, 101, 85, 0.2);
}

.archived-card-title,
.archived-card-parent {
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.archived-card-title {
  color: #39342f;
  font-size: 13px;
  font-weight: 780;
  line-height: 1.35;
  text-align: left;
}

.archived-card-meta,
.archived-card-parent,
.archived-card-time,
.archived-message-empty {
  color: #9a9188;
  font-size: 10.5px;
  line-height: 1.35;
  text-align: left;
}

.archived-card-delete {
  position: absolute;
  top: 0.58rem;
  right: 0.55rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border-radius: 999px;
  color: #aaa198;
  line-height: 1;
  opacity: 0;
}

.archived-card-delete svg {
  display: block;
  width: 0.82rem;
  height: 0.82rem;
  flex: 0 0 auto;
}

.archived-session-card:hover .archived-card-delete,
.archived-session-card.active .archived-card-delete,
.archived-card-delete:focus-visible {
  opacity: 0.78;
}

.archived-card-delete:hover,
.archived-card-delete:focus-visible {
  background: #faecea;
  color: #b64f4f;
  opacity: 1;
}

.archived-pagination {
  min-height: 3.2rem;
  margin: 0;
  padding: 0.65rem;
  border-top-color: rgba(115, 101, 85, 0.1);
  background: rgba(255, 255, 255, 0.34);
}

.archived-pagination-btn {
  min-width: 1.85rem;
  height: 1.85rem;
  border-color: transparent;
  border-radius: 6px;
  background: transparent;
  color: #756d65;
  font-size: 11.5px;
  font-weight: 740;
}

.archived-pagination-btn:hover:not(:disabled) {
  border-color: rgba(115, 101, 85, 0.12);
  background: rgba(255, 255, 255, 0.82);
  color: #39342f;
}

.archived-pagination-btn.active {
  border-color: rgba(157, 123, 80, 0.24);
  background: #f1e7d9;
  color: #765936;
}

.archived-session-preview {
  display: flex;
  flex-direction: column;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.64), transparent 12rem),
    #fbfaf8;
}

.archived-preview-head {
  flex-shrink: 0;
  min-height: 4.5rem;
  padding: 0.85rem 1.15rem 0.85rem 1.35rem;
  border-bottom-color: rgba(115, 101, 85, 0.11);
  background: rgba(255, 255, 255, 0.64);
}

.archived-preview-head h3 {
  max-width: min(46rem, 68vw);
  color: #302c28;
  font-size: 16.5px;
  font-weight: 850;
}

.archived-preview-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 1rem;
  padding: 1.4rem clamp(1rem, 3vw, 2.5rem) 2.5rem;
  scrollbar-gutter: stable;
}

.archived-preview-message {
  width: fit-content;
  max-width: min(100%, 50rem);
  padding: 0.85rem 1.05rem;
  border: 1px solid rgba(115, 101, 85, 0.14);
  border-radius: 8px;
  background: #fff;
  color: var(--text-reading);
  box-shadow: 0 5px 16px rgba(46, 39, 32, 0.055);
}

.archived-preview-message.user {
  align-self: flex-end;
  max-width: min(82%, 42rem);
  border-color: rgba(184, 149, 106, 0.23);
  background: linear-gradient(145deg, #faf6ef 0%, #f5ede2 100%);
}

.archived-preview-message.assistant {
  align-self: flex-start;
  border-color: rgba(115, 101, 85, 0.13);
  background: #fff;
}

.archived-preview-message header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.5rem;
  color: #9a9188;
  font-size: 10.5px;
  line-height: 1;
}

.archived-preview-message header strong {
  color: #81786f;
  font-size: 10.5px;
  font-weight: 760;
  text-transform: uppercase;
}

.archived-preview-message header time {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.archived-preview-message .message-content,
.archived-preview-message :deep(.message-content) {
  color: var(--text-reading);
  font-family: "SF Pro Rounded", var(--font-ui);
  font-size: var(--text-lg);
  font-weight: 600;
  line-height: 1.65;
  letter-spacing: 0.006em;
  overflow-wrap: anywhere;
}

.archived-message-content-plain {
  white-space: pre-wrap;
}

.archived-preview-message :deep(.message-content > :first-child) {
  margin-top: 0;
}

.archived-preview-message :deep(.message-content > :last-child) {
  margin-bottom: 0;
}

.archived-preview-message :deep(.message-content p) {
  margin: 0.5em 0;
}

.archived-preview-message :deep(.message-content h1),
.archived-preview-message :deep(.message-content h2),
.archived-preview-message :deep(.message-content h3),
.archived-preview-message :deep(.message-content h4) {
  letter-spacing: 0;
}

.archived-preview-message :deep(.message-content code) {
  font-family: var(--font-mono);
  font-weight: 650;
}

.archived-preview-message :deep(.message-content pre) {
  max-width: 100%;
  overflow-x: auto;
}

.archived-preview-message :deep(.message-content pre code) {
  font-size: 13px;
  line-height: 1.5;
}

.archived-empty,
.archived-preview-empty {
  margin: auto;
  padding: 1.5rem;
  color: #938a82;
  font-size: 13.5px;
  font-weight: 680;
}

.archived-preview-welcome,
.archived-restore-status {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: min(34rem, calc(100% - 3rem));
  min-height: 24rem;
  margin: auto;
  padding: 2.2rem 2rem;
  border: 1px solid rgba(157, 123, 80, 0.16);
  border-radius: 1.35rem;
  background:
    radial-gradient(
      circle at 50% 0%,
      rgba(184, 149, 106, 0.15),
      transparent 42%
    ),
    rgba(255, 255, 255, 0.68);
  box-shadow:
    0 18px 45px rgba(46, 39, 32, 0.07),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  text-align: center;
}

.archived-preview-welcome-mark,
.archived-restore-status-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.5rem;
  height: 4.5rem;
  margin-bottom: 1rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 1.35rem;
  background: linear-gradient(145deg, #fff8ec, #ead7bd);
  color: #9d7b50;
  box-shadow:
    0 14px 30px rgba(184, 149, 106, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.archived-preview-welcome-mark svg {
  width: 2.6rem;
  height: 2.6rem;
}

.archived-preview-welcome-eyebrow,
.archived-restore-status > p {
  margin: 0 0 0.42rem;
  color: #9d7b50;
  font-size: 12px;
  font-weight: 900;
  letter-spacing: 0.12em;
}

.archived-preview-welcome h3,
.archived-restore-status h3 {
  margin: 0;
  color: #302c28;
  font-size: 21px;
  font-weight: 900;
  line-height: 1.35;
}

.archived-preview-welcome-copy {
  max-width: 28rem;
  margin: 0.7rem 0 1.2rem;
  color: #776e65;
  font-size: 14px;
  font-weight: 680;
  line-height: 1.7;
}

.archived-preview-welcome-steps {
  display: grid;
  gap: 0.55rem;
  width: min(100%, 26rem);
  text-align: left;
}

.archived-preview-welcome-steps > div {
  display: flex;
  align-items: center;
  gap: 0.62rem;
  padding: 0.52rem 0.7rem;
  border: 1px solid rgba(115, 101, 85, 0.1);
  border-radius: 0.75rem;
  background: rgba(255, 255, 255, 0.72);
}

.archived-preview-welcome-steps span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.45rem;
  height: 1.45rem;
  border-radius: 999px;
  background: #f1e7d9;
  color: #80633f;
  font-size: 11.5px;
  font-weight: 900;
}

.archived-preview-welcome-steps p {
  margin: 0;
  color: #625a53;
  font-size: 12.5px;
  font-weight: 760;
}

.archived-preview-welcome-tip {
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: center;
  column-gap: 0.55rem;
  width: min(100%, 26rem);
  margin-top: 1.15rem;
  padding: 0.72rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.9rem;
  background: rgba(250, 244, 235, 0.8);
  text-align: left;
}

.archived-preview-welcome-tip > span {
  grid-row: span 2;
  color: #b8956a;
  font-size: 23px;
  font-weight: 900;
}

.archived-preview-welcome-tip strong {
  color: #765936;
  font-size: 13px;
  font-weight: 900;
}

.archived-preview-welcome-tip small,
.archived-restore-status-hint {
  margin-top: 0.18rem;
  color: #9a9188;
  font-size: 11.5px;
  font-weight: 720;
}

.archived-restore-status {
  min-height: 22rem;
}

.archived-restore-status-icon {
  margin-bottom: 1.05rem;
}

.archived-restore-status-spinner,
.archived-restore-spinner {
  display: block;
  border: 2px solid rgba(157, 123, 80, 0.24);
  border-top-color: #9d7b50;
  border-radius: 50%;
  animation: archived-restore-spin 0.75s linear infinite;
}

.archived-restore-status-spinner {
  width: 2rem;
  height: 2rem;
  border-width: 3px;
}

.archived-restore-spinner {
  width: 0.82rem;
  height: 0.82rem;
  border-width: 2px;
}

.archived-restore-status-check {
  color: #4d8a62;
  font-size: 32px;
  font-weight: 900;
  line-height: 1;
}

.archived-restore-status .archived-restore-status-hint {
  display: block;
  max-width: 28rem;
  margin-top: 0.65rem;
  line-height: 1.55;
}

@keyframes archived-restore-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 900px) {
  .archived-sessions-overlay {
    padding: 0.75rem;
  }

  .archived-sessions-modal {
    width: calc(100vw - 1.5rem);
    height: calc(100vh - 1.5rem);
  }

  .archived-sessions-body {
    grid-template-columns: minmax(16rem, 38vw) minmax(0, 1fr);
  }

  .archived-search {
    margin-left: 0.9rem;
  }

  .archived-preview-messages {
    padding-right: 1rem;
    padding-left: 1rem;
  }

  .archived-preview-message.user {
    max-width: 92%;
  }
}

@media (max-width: 680px) {
  .archived-sessions-head {
    flex-wrap: wrap;
    row-gap: 0.6rem;
  }

  .archived-head-title {
    flex: 1 1 auto;
  }

  /* 窄屏下搜索框整行铺到第二行，避免压掉项目名与关闭按钮。 */
  .archived-search {
    order: 3;
    flex: 1 0 100%;
    margin-left: 0;
  }

  .archived-sessions-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(13rem, 38%) minmax(0, 1fr);
  }

  .archived-sessions-list {
    border-right: 0;
    border-bottom: 1px solid rgba(115, 101, 85, 0.13);
  }

  .archived-preview-head {
    min-height: 3.8rem;
  }

  .archived-preview-head h3 {
    max-width: 56vw;
  }
}

/* 多需求并行面板 - 视觉优化 */
.parallel-demand-panel.open {
  flex-basis: min(56rem, 56vw);
  width: min(56rem, 56vw);
  background:
    radial-gradient(
      circle at 12% 4%,
      rgba(214, 185, 142, 0.16),
      transparent 30%
    ),
    linear-gradient(
      135deg,
      rgba(255, 253, 249, 0.98),
      rgba(248, 243, 236, 0.96)
    );
}

.parallel-demand-shell {
  min-width: 44rem;
}

.parallel-demand-inner {
  grid-template-columns: minmax(17rem, 0.88fr) minmax(22rem, 1.45fr);
  gap: 1rem;
  padding: 1rem;
}

.parallel-demand-groups,
.parallel-requirement-detail {
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 1.25rem;
  background: rgba(255, 255, 255, 0.72);
  box-shadow:
    0 18px 42px rgba(91, 63, 37, 0.07),
    inset 0 1px 0 rgba(255, 255, 255, 0.8);
  backdrop-filter: blur(14px);
}

.parallel-demand-groups {
  padding: 0.9rem;
}

.parallel-demand-groups.locked,
.parallel-requirement-detail.locked {
  cursor: not-allowed;
}

.parallel-demand-groups.locked .parallel-demand-item-row,
.parallel-demand-groups.locked .parallel-demand-add-item,
.parallel-requirement-detail.locked .parallel-requirement-content-card,
.parallel-requirement-detail.locked .parallel-sub-chat {
  opacity: 0.72;
}

.parallel-demand-groups.locked .parallel-demand-item-row:hover {
  border-color: transparent;
  background: rgba(255, 255, 255, 0.46);
  box-shadow: none;
  transform: none;
}

.parallel-demand-add-group {
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.12);
  border-radius: 1rem;
  background: rgba(255, 252, 247, 0.78);
}

.parallel-demand-add-group input,
.parallel-demand-add-item input,
.parallel-demand-search {
  height: 2.45rem;
  border-radius: 0.85rem;
  border-color: rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.96);
  color: var(--text);
  font-size: 13.5px;
  font-weight: 720;
}

.parallel-demand-search {
  margin-bottom: 0.85rem;
  padding-left: 2rem;
  background:
    linear-gradient(rgba(255, 255, 255, 0.96), rgba(255, 255, 255, 0.96)),
    radial-gradient(circle, rgba(184, 149, 106, 0.7) 35%, transparent 38%);
  background-repeat: no-repeat;
  background-size:
    auto,
    0.55rem 0.55rem;
  background-position:
    0 0,
    0.85rem center;
}

.parallel-demand-add-group button,
.parallel-demand-add-item button {
  height: 2.45rem;
  border-radius: 0.85rem;
  background: linear-gradient(145deg, #d9bf96 0%, #bf9762 100%);
  color: #fff;
  box-shadow: 0 10px 22px rgba(184, 149, 106, 0.22);
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease,
    filter 0.16s ease;
}

.parallel-demand-add-group button:hover,
.parallel-demand-add-item button:hover {
  color: #fff;
  transform: translateY(-1px);
  filter: saturate(1.04);
  box-shadow: 0 14px 26px rgba(184, 149, 106, 0.28);
}

.parallel-demand-group {
  margin-bottom: 0.85rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 1rem;
  background: rgba(255, 255, 255, 0.58);
}

.parallel-demand-group h3,
.parallel-demand-items {
  background: transparent;
}

.parallel-demand-group h3 {
  position: sticky;
  top: -0.9rem;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
  padding: 0.85rem 0.95rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.12);
  background: linear-gradient(
    180deg,
    rgba(250, 244, 235, 0.96),
    rgba(245, 236, 224, 0.9)
  );
  color: var(--text-heading);
  font-size: 15px;
  font-weight: 900;
}

.parallel-demand-group h3::before {
  content: "";
  width: 0.52rem;
  height: 0.52rem;
  border-radius: 999px;
  background: linear-gradient(145deg, #d6b98e, #b8956a);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.12);
}

.parallel-demand-group h3 > span {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.parallel-demand-group-branch {
  margin-left: 0.4rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 850;
}

.parallel-demand-start-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.32rem;
  height: 1.75rem;
  padding: 0 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.88);
  color: var(--primary-hover);
  box-shadow: 0 5px 14px rgba(91, 63, 37, 0.08);
  font-size: 11.5px;
  font-weight: 900;
}

.parallel-demand-start-btn.running {
  border-color: rgba(184, 149, 106, 0.38);
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.96),
    rgba(250, 239, 220, 0.92)
  );
  color: var(--primary-hover);
  opacity: 1;
  box-shadow: 0 8px 18px rgba(184, 149, 106, 0.18);
}

.parallel-demand-start-spinner {
  width: 0.68rem;
  height: 0.68rem;
  border: 2px solid rgba(184, 149, 106, 0.28);
  border-top-color: var(--primary-hover);
  border-radius: 50%;
  animation: parallel-demand-spin 0.75s linear infinite;
}

.parallel-demand-group-delete-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  padding: 0 0 0.08rem;
  border: 1px solid rgba(199, 91, 91, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-faint);
  box-shadow: 0 5px 14px rgba(91, 63, 37, 0.06);
  font-size: 16px;
  font-weight: 900;
  line-height: 1;
}

.parallel-demand-start-btn:hover:not(:disabled) {
  background: #fff;
  color: var(--primary-hover);
  transform: translateY(-1px);
}

.parallel-demand-group-delete-btn:hover:not(:disabled) {
  background: rgba(199, 91, 91, 0.1);
  color: var(--danger);
  transform: translateY(-1px);
}

.parallel-demand-start-btn:disabled,
.parallel-demand-group-delete-btn:disabled {
  cursor: not-allowed;
  opacity: 0.52;
  box-shadow: none;
}

.parallel-demand-start-btn.running:disabled {
  opacity: 1;
  box-shadow: 0 8px 18px rgba(184, 149, 106, 0.18);
}

@keyframes parallel-demand-spin {
  to {
    transform: rotate(360deg);
  }
}

.parallel-demand-items {
  width: auto;
  margin: 0;
  padding: 0.65rem;
  gap: 0.42rem;
}

.parallel-demand-item-row {
  min-height: 2.25rem;
  padding: 0.26rem 0.35rem 0.26rem 0.55rem;
  border: 1px solid transparent;
  border-radius: 0.8rem;
  background: rgba(255, 255, 255, 0.46);
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    transform 0.16s ease;
}

.parallel-demand-item-row:hover {
  border-color: rgba(184, 149, 106, 0.18);
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 8px 18px rgba(91, 63, 37, 0.06);
  transform: translateY(-1px);
}

.parallel-demand-item-row.active {
  border-color: rgba(184, 149, 106, 0.36);
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.98),
    rgba(251, 245, 236, 0.94)
  );
  box-shadow:
    0 10px 22px rgba(91, 63, 37, 0.1),
    inset 3px 0 0 #b8956a;
}

.parallel-demand-item-row.running {
  border-color: rgba(52, 132, 82, 0.34);
  background: linear-gradient(
    180deg,
    rgba(244, 255, 248, 0.98),
    rgba(233, 249, 239, 0.92)
  );
  box-shadow:
    0 10px 22px rgba(52, 132, 82, 0.1),
    inset 3px 0 0 #348452;
}

.parallel-demand-item-row.running .parallel-demand-item-title::after {
  content: "执行中";
  margin-left: 0.45rem;
  color: #348452;
  font-size: 11px;
  font-weight: 900;
}

.parallel-demand-item-row.completed {
  border-color: rgba(52, 132, 82, 0.22);
  background: linear-gradient(
    180deg,
    rgba(247, 252, 249, 0.94),
    rgba(239, 248, 243, 0.82)
  );
  box-shadow: inset 3px 0 0 rgba(52, 132, 82, 0.58);
  cursor: not-allowed;
}

.parallel-demand-item-row.completed .parallel-demand-item-title {
  color: var(--text-muted);
  opacity: 0.78;
}

.parallel-demand-item-row.completed .parallel-demand-item-title > span {
  text-decoration: line-through;
  text-decoration-thickness: 2px;
  text-decoration-color: rgba(52, 132, 82, 0.45);
}

.parallel-demand-item-action.complete:hover {
  background: rgba(52, 132, 82, 0.12);
  color: #348452;
}

.parallel-demand-item-action.complete.loading,
.parallel-demand-item-action.danger.loading {
  opacity: 1;
  cursor: wait;
}

.parallel-demand-item-action.complete.loading {
  background: rgba(52, 132, 82, 0.12);
  color: #348452;
}

.parallel-demand-item-action.danger.loading {
  background: rgba(199, 91, 91, 0.12);
  color: var(--danger);
}

.parallel-demand-item-action.complete.loading:disabled,
.parallel-demand-item-action.danger.loading:disabled {
  opacity: 1;
}

.parallel-demand-item-spinner {
  display: block;
  box-sizing: border-box;
  width: 0.86rem;
  height: 0.86rem;
  border: 2px solid rgba(52, 132, 82, 0.18);
  border-top-color: #348452;
  border-radius: 50%;
  animation: parallel-demand-spin 0.75s linear infinite;
}

.parallel-demand-item-spinner.danger {
  border-color: rgba(199, 91, 91, 0.2);
  border-top-color: var(--danger);
}

.parallel-demand-completed-badge {
  flex: 0 0 auto;
  padding: 0.18rem 0.42rem;
  border: 1px solid rgba(52, 132, 82, 0.18);
  border-radius: 999px;
  background: rgba(52, 132, 82, 0.08);
  color: #348452;
  font-size: 11px;
  font-weight: 900;
  white-space: nowrap;
}

.parallel-demand-item-title {
  color: var(--text);
  font-size: 14px;
  font-weight: 820;
}

.parallel-demand-item-row.active .parallel-demand-item-title {
  color: var(--primary-hover);
}

.parallel-demand-item-action {
  width: 1.65rem;
  height: 1.65rem;
  background: rgba(250, 246, 239, 0.9);
  opacity: 0.4;
}

.parallel-demand-item-row.active .parallel-demand-item-action,
.parallel-demand-item-row:hover .parallel-demand-item-action,
.parallel-demand-item-row:focus-within .parallel-demand-item-action {
  opacity: 1;
}

.parallel-demand-add-item {
  margin-top: 0.35rem;
  padding: 0.45rem;
  border: 1px dashed rgba(184, 149, 106, 0.22);
  border-radius: 0.9rem;
  background: rgba(250, 246, 239, 0.54);
}

.parallel-demand-tabs {
  align-self: center;
  margin-bottom: 0.2rem;
  padding: 0.25rem;
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(250, 246, 239, 0.84);
  box-shadow:
    0 10px 24px rgba(91, 63, 37, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.85);
}

.parallel-demand-tabs button {
  min-width: 6.3rem;
  height: 2.15rem;
  color: var(--text-muted);
}

.parallel-demand-tabs button.active {
  color: var(--text-heading);
  background: #fff;
  box-shadow: 0 7px 18px rgba(91, 63, 37, 0.12);
}

.parallel-requirement-content-card {
  flex: 1;
  min-height: 0;
  padding: 1.25rem;
  border-radius: 1.2rem;
  border-color: rgba(184, 149, 106, 0.16);
  background:
    radial-gradient(
      circle at 100% 0%,
      rgba(184, 149, 106, 0.08),
      transparent 34%
    ),
    linear-gradient(
      180deg,
      rgba(255, 255, 255, 0.98),
      rgba(255, 252, 247, 0.92)
    );
}

.parallel-requirement-content-card p {
  margin: 0;
  color: var(--primary-hover);
  font-size: 12px;
  letter-spacing: 0.08em;
}

.parallel-requirement-content-card h3 {
  padding-bottom: 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.12);
  color: var(--text-heading);
  font-size: 20px;
  line-height: 1.35;
}

.parallel-requirement-target-branch {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.58rem 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 0.8rem;
  background: rgba(250, 246, 239, 0.62);
}

.parallel-requirement-target-branch span {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 900;
}

.parallel-requirement-target-branch code {
  min-width: 0;
  overflow: hidden;
  color: var(--primary-hover);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.parallel-requirement-content-card textarea {
  flex: 1;
  min-height: 16rem;
  padding: 1rem;
  border-radius: 1rem;
  background: rgba(255, 255, 255, 0.92);
  font-size: 14.5px;
  line-height: 1.68;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.parallel-requirement-composer-box {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 1px 2px rgba(82, 68, 52, 0.04);
  transition:
    border-color 0.18s ease,
    background 0.18s ease,
    box-shadow 0.18s ease;
}

.parallel-requirement-composer-box:focus-within {
  border-color: rgba(184, 149, 106, 0.32);
  background: rgba(255, 255, 255, 0.92);
  box-shadow:
    0 0 0 3px rgba(184, 149, 106, 0.08),
    0 2px 8px rgba(82, 68, 52, 0.05);
}

.parallel-requirement-composer-box textarea {
  flex: 1;
  min-height: 16rem;
  padding: 0.9rem 1rem;
  border: 0;
  border-radius: 0;
  outline: none;
  resize: none;
  background: transparent;
  box-shadow: none;
}

.parallel-requirement-composer-box textarea:focus {
  border-color: transparent;
  box-shadow: none;
}

.parallel-requirement-composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.65rem 0.75rem 0;
}

.parallel-requirement-composer-attachments .attachment-preview {
  --attachment-accent: #64748b;
  --attachment-soft: #f1f5f9;
  --attachment-border: rgba(100, 116, 139, 0.3);
  position: relative;
  overflow: hidden;
  border: 1px solid var(--attachment-border);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 3px 10px rgba(52, 58, 68, 0.08);
  transition:
    transform 0.16s ease,
    box-shadow 0.16s ease;
}

.parallel-requirement-composer-attachments .attachment-preview:hover {
  transform: translateY(-2px);
  box-shadow: 0 7px 16px rgba(52, 58, 68, 0.12);
}

.parallel-requirement-composer-attachments .attachment-type-csv {
  --attachment-accent: #0f766e;
  --attachment-soft: #e6f6f3;
  --attachment-border: rgba(15, 118, 110, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-docx {
  --attachment-accent: #2563a9;
  --attachment-soft: #eaf2fb;
  --attachment-border: rgba(37, 99, 169, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-html {
  --attachment-accent: #c2410c;
  --attachment-soft: #fff0e8;
  --attachment-border: rgba(194, 65, 12, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-js {
  --attachment-accent: #8a6800;
  --attachment-soft: #fff7cf;
  --attachment-border: rgba(138, 104, 0, 0.3);
}
.parallel-requirement-composer-attachments .attachment-type-json {
  --attachment-accent: #6d4bb8;
  --attachment-soft: #f2edfc;
  --attachment-border: rgba(109, 75, 184, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-md {
  --attachment-accent: #176b87;
  --attachment-soft: #e9f6fa;
  --attachment-border: rgba(23, 107, 135, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-pdf {
  --attachment-accent: #c9363e;
  --attachment-soft: #fff0f1;
  --attachment-border: rgba(201, 54, 62, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-png {
  --attachment-accent: #a23b72;
  --attachment-soft: #fbeef5;
  --attachment-border: rgba(162, 59, 114, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-txt {
  --attachment-accent: #596579;
  --attachment-soft: #eef1f5;
  --attachment-border: rgba(89, 101, 121, 0.28);
}
.parallel-requirement-composer-attachments .attachment-type-xlsx {
  --attachment-accent: #287647;
  --attachment-soft: #e9f5ed;
  --attachment-border: rgba(40, 118, 71, 0.28);
}

.parallel-requirement-composer-attachments .attachment-preview-image {
  display: block;
  width: 72px;
  height: 72px;
  object-fit: cover;
  cursor: zoom-in;
}

.parallel-requirement-composer-attachments .attachment-preview-file {
  position: relative;
  display: grid;
  grid-template-columns: 2.4rem minmax(0, 1fr);
  align-items: center;
  gap: 0.58rem;
  width: 176px;
  height: 78px;
  padding: 0.58rem 1.75rem 0.58rem 0.58rem;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: linear-gradient(135deg, #fff 52%, var(--attachment-soft));
  box-shadow: none;
  color: inherit;
  cursor: zoom-in;
  text-align: left;
}

.parallel-requirement-composer-attachments .attachment-preview-file:hover {
  transform: none;
}

.parallel-requirement-composer-attachments .attachment-file-zoom {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(28, 34, 43, 0.5);
  color: #fff;
  opacity: 0;
  transition: opacity 0.16s ease;
}

.parallel-requirement-composer-attachments
  .attachment-preview-file:hover
  .attachment-file-zoom,
.parallel-requirement-composer-attachments
  .attachment-preview-file:focus-visible
  .attachment-file-zoom {
  opacity: 1;
}

.parallel-requirement-composer-attachments .attachment-file-zoom svg {
  width: 1.5rem;
  height: 1.5rem;
}

.parallel-requirement-composer-attachments .attachment-file-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.4rem;
  height: 2.9rem;
  border: 1px solid var(--attachment-border);
  border-radius: 5px;
  background: var(--attachment-soft);
  color: var(--attachment-accent);
  font-size: 9px;
  font-weight: 950;
  text-transform: uppercase;
}

.parallel-requirement-composer-attachments .attachment-file-copy {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  min-width: 0;
}

.parallel-requirement-composer-attachments .attachment-preview-name {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 750;
  line-height: 1.3;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow-wrap: anywhere;
}

.parallel-requirement-composer-attachments .attachment-preview-meta {
  overflow: hidden;
  color: var(--attachment-accent);
  font-size: 9.5px;
  font-weight: 850;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.parallel-requirement-composer-attachments .attachment-remove {
  position: absolute;
  z-index: 2;
  top: 0.2rem;
  right: 0.2rem;
  width: 1.25rem;
  height: 1.25rem;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  box-shadow: none;
  font-size: var(--text-base);
  line-height: 1;
}

.file-input-hidden {
  display: none;
}

.parallel-requirement-composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.parallel-requirement-composer-left {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 750;
}

.parallel-requirement-attach-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(158, 142, 122, 0.14);
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.55);
  color: var(--text-muted);
  box-shadow: none;
}

.parallel-requirement-attach-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}

.parallel-requirement-attach-btn:hover {
  border-color: rgba(184, 149, 106, 0.28);
  color: var(--primary);
  background: rgba(255, 255, 255, 0.85);
  transform: none;
}

.parallel-requirement-save-btn {
  min-width: 5.8rem;
  height: 2.45rem;
  box-shadow: 0 12px 24px rgba(184, 149, 106, 0.28);
}

.parallel-requirement-detail-empty,
.parallel-demand-empty,
.parallel-demand-error,
.parallel-demand-saving {
  color: var(--text-muted);
}

.parallel-sub-chat-composer textarea {
  border-radius: 1rem;
}

@media (max-width: 1500px) {
  .parallel-demand-panel.open {
    flex-basis: min(50rem, 58vw);
    width: min(50rem, 58vw);
  }
  .parallel-demand-inner {
    grid-template-columns: minmax(15rem, 0.9fr) minmax(19rem, 1.35fr);
    gap: 0.85rem;
    padding: 0.85rem;
  }
}
</style>

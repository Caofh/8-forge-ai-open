<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import type {
  AgentSession,
  AgentSessionMeta,
  ProjectGroup,
  WorkspaceProject,
} from "@shared/agents/types";
import { AgentErrors } from "@shared/agents/errors";
import { projectParentLabel } from "@/utils/project-path";
import { useRelativeTime } from "@/composables/agent/useRelativeTime";
import { useToast } from "@/composables/useToast";
import { translateError, translateSessionTitle } from "@/i18n/utils/translate";
import FloatingTooltip from "@/components/agent/FloatingTooltip.vue";
import { useFloatingTooltip } from "@/composables/useFloatingTooltip";
import {
  imageItemFromSrc,
  useImagePreview,
} from "@/composables/useImagePreview";
import { renderMarkdown } from "@/utils/markdown";
import {
  insertTextAtTextarea,
  markdownImageBlock,
  saveMarkdownImagesFromClipboard,
  saveMarkdownImagesFromDrop,
} from "@/utils/markdown-images";

const props = defineProps<{
  projects: WorkspaceProject[];
  /** 用户自定义项目分组（可为空数组） */
  groups?: ProjectGroup[];
  sessions: AgentSessionMeta[];
  activeProjectId: string;
  currentSessionId: string | null;
  pendingSessionIds: string[];
  canAddProject: boolean;
  canDeleteProject: boolean;
  currentConversationBusy?: boolean;
  /** 项目维度忙碌：仅当该项目自身存在进行中的 session 时，才会出现在此列表中 */
  busyProjectIds?: string[];
  initialLoading?: boolean;
  loadingProjectIds?: string[];
}>();

const emit = defineEmits<{
  "select-session": [id: string];
  "new-chat": [projectId: string];
  /** 添加项目；可选 groupId 表示新建后直接归属到该分组 */
  "add-project": [groupId?: string];
  "create-worktree-project": [projectId: string];
  "open-settings": [];
  /** 快捷项：打开设置弹窗并直接切到指定 tab */
  "open-settings-section": [
    section: "scheduledTasks" | "skills" | "mcpServices" | "dataRecords",
  ];
  /** 快捷项：打开「插件市场」弹窗 */
  "open-plugin-market": [];
  "open-project-settings": [projectId: string];
  "open-preset-tasks": [projectId: string];
  "request-delete-project": [id: string, event: Event];
  "request-delete-session": [id: string, event: Event];
  "archive-session": [id: string, event: Event];
  "open-archived-sessions": [projectId: string, event: Event];
  "sessions-changed": [session?: AgentSession | AgentSessionMeta];
  "session-moved": [
    session: AgentSession,
    sourceProjectId: string,
    targetProjectId: string,
  ];
  "projects-changed": [project?: WorkspaceProject];
  "project-expanded": [projectId: string];
  /** 分组增删改后通知父级重新拉取工作区数据 */
  "groups-changed": [];
}>();

const i18n = useI18n({ useScope: "global" });
const { t } = i18n;
const { formatRelativeTime } = useRelativeTime(t);
const toast = useToast();

function isSessionGenerating(sessionId: string) {
  return props.pendingSessionIds.includes(sessionId);
}

/**
 * 「N 个会话执行中…」的计数来源：与项目行 / 会话行上的绿点完全同一份账本
 * （pendingSessionIds），所以文案出现 <=> 至少有一个绿点在闪，不会出现
 * 文案说在跑却看不到任何绿点、或绿点在跑而标题不提示的错位。
 */
const runningSessionCount = computed(
  () => new Set(props.pendingSessionIds).size,
);

/** 项目树滚动容器：点击「N 个会话执行中…」时用它把目标会话行滚进可视区。 */
const projectTreeRef = ref<HTMLElement | null>(null);
/**
 * 项目树「回到顶部 / 回到底部」浮动按钮的显示状态。
 *
 * 判定就是用户描述的那两条：滚离顶部才出现「回到顶部」，没到底才出现「回到底部」。
 * 1px 的容差不是为了宽松，而是为了吸掉平滑滚动的亚像素余量（scrollTop 可能是
 * 12.0001）与 Retina 下的取整误差 —— 否则滚到底后按钮还会闪一下再消失。
 */
const treeCanScrollTop = ref(false);
const treeCanScrollBottom = ref(false);
let treeScrollStateFrame: number | null = null;

function updateTreeScrollButtons() {
  const el = projectTreeRef.value;
  if (!el) {
    treeCanScrollTop.value = false;
    treeCanScrollBottom.value = false;
    return;
  }
  treeCanScrollTop.value = el.scrollTop > 1;
  treeCanScrollBottom.value =
    el.scrollHeight - el.scrollTop - el.clientHeight > 1;
}

/** 帧内合并：滚动事件本身就是高频的，一帧最多算一次布局。 */
function scheduleTreeScrollButtonsUpdate() {
  if (treeScrollStateFrame !== null) return;
  treeScrollStateFrame = window.requestAnimationFrame(() => {
    treeScrollStateFrame = null;
    updateTreeScrollButtons();
  });
}

function handleProjectTreeScroll() {
  updateTreeScrollButtons();
}

function scrollProjectTreeToTop() {
  projectTreeRef.value?.scrollTo({ top: 0, behavior: "smooth" });
}

function scrollProjectTreeToBottom() {
  const el = projectTreeRef.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
}

/** 上一次点击提示切换到的会话 id，用于「从上到下依次」循环。 */
const lastRunningCycleId = ref<string | null>(null);
let runningHintScrollTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 执行中的会话，按左侧列表「从上到下」的真实展示顺序排列：
 * 分组区段顺序 → 区段内项目顺序 → 项目内会话（按 updatedAt 倒序，与列表一致）。
 * 因此点击提示时的切换顺序，与用户眼睛在侧栏里从上往下扫的顺序完全一致。
 */
const runningSessionsInTreeOrder = computed<AgentSessionMeta[]>(() => {
  const ordered: AgentSessionMeta[] = [];
  for (const section of projectGroupSections.value) {
    for (const project of section.projects) {
      for (const session of sessionsForProject(project.id)) {
        if (isSessionGenerating(session.id)) ordered.push(session);
      }
    }
  }
  return ordered;
});

/**
 * 把目标会话行滚进项目树可视区（只滚这个列表容器，不动外层页面）。
 * behavior 默认平滑；首次进入 ai-agent 时的自动定位传 "auto"，
 * 避免开屏就出现一段列表滚动动画。
 */
function scrollSessionIntoView(
  sessionId: string,
  behavior: ScrollBehavior = "smooth",
) {
  const container = projectTreeRef.value;
  if (!container) return;
  const row = container.querySelector<HTMLElement>(
    `[data-session-id="${sessionId}"]`,
  );
  if (!row) return;
  const containerRect = container.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  // 行被折叠/隐藏时高度为 0，rect 全是 0，按它算出的偏移会把列表滚飞；
  // 这种情况交给后面的校正再试一次（展开过渡结束后高度才有值）。
  if (rowRect.height === 0) return;
  const margin = 8;
  if (rowRect.top < containerRect.top + margin) {
    container.scrollBy({
      top: rowRect.top - containerRect.top - margin,
      behavior,
    });
  } else if (rowRect.bottom > containerRect.bottom - margin) {
    container.scrollBy({
      top: rowRect.bottom - containerRect.bottom + margin,
      behavior,
    });
  }
}

/**
 * 展开目标会话所在的分组与项目。
 * 折叠状态下会话行是 grid 0fr 收起的，DOM 里存在但高度为 0，
 * 直接滚过去会停在错误位置，所以必须先把祖先展开。
 */
function expandSessionAncestors(session: AgentSessionMeta) {
  const project = props.projects.find((p) => p.id === session.projectId);
  if (projectGroups.value.length) {
    const sectionKey = project?.groupId || UNGROUPED_GROUP_KEY;
    if (isGroupCollapsed(sectionKey)) toggleGroupCollapse(sectionKey);
  }
  expandProject(session.projectId);
}

function scheduleScrollToSession(
  sessionId: string,
  behavior: ScrollBehavior = "smooth",
) {
  if (runningHintScrollTimer) clearTimeout(runningHintScrollTimer);
  nextTick(() => {
    scrollSessionIntoView(sessionId, behavior);
    // 折叠展开是 0.16s 的 grid 过渡，滚动一次时高度还没定，补一次校正。
    runningHintScrollTimer = setTimeout(() => {
      scrollSessionIntoView(sessionId, behavior);
      runningHintScrollTimer = null;
    }, 200);
  });
}

/**
 * 点击「N 个会话执行中…」：从左到右依次切换（到末尾回到第一个）。
 * 起始点优先取「当前选中的会话」，它不在执行中时则从上一次点过的会话继续，
 * 都没有则从列表第一个执行中的会话开始。
 */
function handleRunningHintClick() {
  const running = runningSessionsInTreeOrder.value;
  if (!running.length) return;
  hideButtonTooltip();
  const currentIndex = running.findIndex(
    (s) => s.id === props.currentSessionId,
  );
  const lastIndex = running.findIndex((s) => s.id === lastRunningCycleId.value);
  let nextIndex = 0;
  if (currentIndex >= 0) nextIndex = (currentIndex + 1) % running.length;
  else if (lastIndex >= 0) nextIndex = (lastIndex + 1) % running.length;

  const target = running[nextIndex];
  lastRunningCycleId.value = target.id;
  closeSessionContextMenu();
  expandSessionAncestors(target);
  // 点击提示是一次明确的跳转动作：不复用 onSelectSession，
  // 避免「正在行内重命名 / 编辑」时把这次切换静默吞掉。
  emit("select-session", target.id);
  scheduleScrollToSession(target.id);
}

/**
 * 项目维度忙碌：仅当该项目自身存在进行中的 session 时才为 true。
 * 与其它项目完全隔离——别的项目有模型在跑，不影响本项目的设置/删除按钮。
 */
function isProjectBusy(projectId: string) {
  return props.busyProjectIds?.includes(projectId) ?? false;
}

function projectBusyTitle(projectId: string) {
  return isProjectBusy(projectId) ? "模型进行中，此功能不可用" : "";
}

const disabledWhileBusyTitle = computed(() =>
  props.currentConversationBusy ? "模型进行中，此功能不可用" : "",
);
/**
 * 会话级忙碌提示：归档 / 迁移 / 删除只受「该会话自身是否进行中」约束。
 * 其它会话（含当前选中会话）正在生成时，不应禁用本会话的操作。
 */
function sessionBusyTitle(sessionId: string) {
  return isSessionGenerating(sessionId) ? "模型进行中，此功能不可用" : "";
}

/**
 * 快捷项「新建会话」：在当前项目下新建会话，与项目行上的「+」等价。
 * 没有当前项目时按钮本身是禁用的，这里再做一次兜底。
 */
function handleQuickNewChat() {
  if (!props.activeProjectId) return;
  emit("new-chat", props.activeProjectId);
}

const collapsedProjects = ref<Record<string, boolean>>({});
const renamingSessionId = ref<string | null>(null);
const renamingTitle = ref("");
const renameInputRef = ref<HTMLInputElement | null>(null);
const imeComposing = ref(false);
const pendingSessionRenameCommit = ref(false);
const editingTarget = ref<
  { type: "project"; id: string } | { type: "session"; id: string } | null
>(null);
/** 「未分组」虚拟行在折叠状态记录里的 key（真实分组用 group.id） */
const UNGROUPED_GROUP_KEY = "__ungrouped__";
/** 分组折叠状态 */
const collapsedGroups = ref<Record<string, boolean>>({});
/** 分组重命名中的分组 id 与草稿名 */
const renamingGroupId = ref<string | null>(null);
const renamingGroupName = ref("");
const groupRenameInputRef = ref<HTMLInputElement | null>(null);
const groupRenameImeComposing = ref(false);
const groupRenamePendingCommit = ref(false);
/** 「创建分组」弹窗是否打开，以及弹窗内的名称草稿 */
const creatingGroup = ref(false);
const creatingGroupName = ref("");
const groupCreateInputRef = ref<HTMLInputElement | null>(null);
const groupCreateImeComposing = ref(false);
const groupCreatePendingCommit = ref(false);
const groupActionSaving = ref(false);
/** 分组操作错误提示（增删改/移动） */
const groupError = ref("");
/**
 * 分组标题行的按下位置是否落在「正在重命名」的那一行里（记录该行的 section.key）。
 * 重命名输入框失焦落盘会先于整行 click 发生，单靠 renamingGroupId 判断会漏，
 * 所以在 mousedown 那一刻先记下来；每次 mousedown 都会覆盖它，
 * 因此不会把后续的正常点击误判成「刚结束重命名」。
 */
let groupHeaderRenamePressKey: string | null = null;
/** 待删除的分组（确认弹窗） */
const pendingDeleteGroup = ref<ProjectGroup | null>(null);
/** 分组内仍有项目时的「不可删除」提示 */
const blockedDeleteGroup = ref<{ name: string; count: number } | null>(null);
/** 项目「移动到分组」弹窗状态 */
const movingProjectId = ref<string | null>(null);
const movingProjectTargetGroupId = ref<string>("");
const movingProjectSaving = ref(false);
const movingProjectError = ref("");
const movingSessionId = ref<string | null>(null);
const movingTargetProjectId = ref("");
const moveSessionError = ref("");
const movingSessionSaving = ref(false);
const editName = ref("");
const editRootPath = ref("");
const editDescription = ref("");
/** 项目 git 地址（只读展示，来自主进程 SQLite 记录的项目字段，不可编辑） */
const editGitRemoteUrl = ref("");
const editGitRemoteLoading = ref(false);
/** 项目路径当前是否已不存在（不存在时给出「拉取git仓库」恢复入口） */
const editProjectPathMissing = ref(false);
/** 是否正在把「打开终端执行 git clone」的命令交出去（仅覆盖这个瞬时动作） */
const editGitPullBusy = ref(false);
/**
 * 「配置git」弹窗：非 Git 项目在此输入远程地址，主进程就地 git init + 配置 origin，
 * 完成后项目升级为 Git 仓库（git 地址字段同时写入）。
 */
const gitInitDialogOpen = ref(false);
const gitInitAddress = ref("");
const gitInitBusy = ref(false);
const gitInitError = ref("");
/**
 * 「删除git配置」弹窗：Git 项目在此二次确认后移除项目目录里的 .git，
 * 项目退回普通文件夹（git 地址字段同时清空）。
 */
const gitRemoveDialogOpen = ref(false);
const gitRemoveBusy = ref(false);
const gitRemoveError = ref("");
/**
 * 当前编辑的项目目录是否为 Git 仓库（null = 探测中）。
 * 判定走 libgit2 discover（checkGitTreeProject），与「能否进入 Git 树」一致：
 * false 说明这个项目在 git 眼里根本不是仓库，此时给出「配置git」入口。
 */
const editProjectIsGitRepo = ref<boolean | null>(null);
/**
 * 当前编辑的项目目录「自己」是否有 .git（null = 探测中）。
 * 与上一条的区别：父级目录是仓库时 isGitRepo 为 true，但这里仍是 false。
 * 只有本目录自带 .git 才谈得上删除，因此「删除git配置」入口只看这个值。
 */
const editProjectHasLocalGit = ref<boolean | null>(null);
const editDescriptionTextareaRef = ref<HTMLTextAreaElement | null>(null);
const editError = ref("");
const PROJECT_SKILLS_HINT_DISMISSED_KEY =
  "8-forge-ai:project-skills-hint-dismissed";

const { open: openImagePreview } = useImagePreview();

const {
  tooltip: buttonTooltip,
  show: showButtonTooltip,
  hide: hideButtonTooltip,
} = useFloatingTooltip();
/**
 * 项目行悬浮提示：同一个浮层里纵向排布「项目介绍」与「技能提示」，
 * 二者都为空时整体不渲染，因此永远不会互相遮挡。
 */
const projectHintTooltip = ref<{
  /** 项目介绍（Markdown 原文）；未配置介绍时为空串 */
  description: string;
  /** 技能提示文案；用户点过「不再提醒」后为空串 */
  skillHint: string;
  x: number;
  y: number;
} | null>(null);
/** 悬浮介绍用 Markdown 渲染，与编辑弹窗里的预览保持同一套渲染规则。 */
const projectHintDescriptionHtml = computed(() =>
  renderMarkdown(projectHintTooltip.value?.description ?? ""),
);
const projectSkillsHintDismissed = ref(false);
const projectSortOpen = ref(false);
const projectSortDraft = ref<WorkspaceProject[]>([]);
/** 排序弹窗中的分组草稿顺序（不含「未分组」，它始终固定在分组之上） */
const projectSortGroupDraft = ref<ProjectGroup[]>([]);
const projectSortSaving = ref(false);
const projectSortError = ref("");
const draggingProjectId = ref<string | null>(null);
const lastProjectSortDragOverId = ref<string | null>(null);
const draggingSortGroupId = ref<string | null>(null);
const lastProjectSortGroupDragOverId = ref<string | null>(null);
const sessionContextMenu = ref<{
  visible: boolean;
  session: AgentSessionMeta | null;
  x: number;
  y: number;
}>({
  visible: false,
  session: null,
  x: 0,
  y: 0,
});
let hideProjectHintTimer: ReturnType<typeof setTimeout> | null = null;
let projectsTreeInitialized = false;

function closeSessionContextMenu() {
  sessionContextMenu.value.visible = false;
}

function handleDocumentClickForSessionMenu(event: MouseEvent) {
  const target = event.target as Element | null;
  if (target?.closest(".session-context-menu")) return;
  closeSessionContextMenu();
}

onMounted(() => {
  projectSkillsHintDismissed.value =
    localStorage.getItem(PROJECT_SKILLS_HINT_DISMISSED_KEY) === "1";
  document.addEventListener("click", handleDocumentClickForSessionMenu);
  window.addEventListener("resize", scheduleTreeScrollButtonsUpdate);
  // 首帧后才知道有没有溢出（列表高度依赖会话数量与展开状态）。
  void nextTick(() => updateTreeScrollButtons());
});

onUnmounted(() => {
  document.removeEventListener("click", handleDocumentClickForSessionMenu);
  window.removeEventListener("resize", scheduleTreeScrollButtonsUpdate);
  if (treeScrollStateFrame !== null) {
    window.cancelAnimationFrame(treeScrollStateFrame);
    treeScrollStateFrame = null;
  }
  if (runningHintScrollTimer) {
    clearTimeout(runningHintScrollTimer);
    runningHintScrollTimer = null;
  }
});

watch(
  () => props.currentSessionId,
  (sessionId) => {
    if (!sessionId) return;
    const meta = props.sessions.find((s) => s.id === sessionId);
    if (meta) expandProject(meta.projectId);
  },
);

watch(
  () => props.projects,
  (projects) => {
    if (!projectsTreeInitialized && projects.length) {
      collapsedProjects.value = Object.fromEntries(
        projects
          .filter((p) => p.id !== props.activeProjectId)
          .map((p) => [p.id, true]),
      );
      projectsTreeInitialized = true;
    }
  },
  { immediate: true },
);

const sessionsByProject = computed(() => {
  const grouped = new Map<string, AgentSessionMeta[]>();
  for (const session of props.sessions) {
    const projectSessions = grouped.get(session.projectId);
    if (projectSessions) {
      projectSessions.push(session);
    } else {
      grouped.set(session.projectId, [session]);
    }
  }
  for (const projectSessions of grouped.values()) {
    projectSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return grouped;
});

function sessionsForProject(projectId: string) {
  return sessionsByProject.value.get(projectId) ?? [];
}

function showSessionSkeletonForProject(projectId: string) {
  const projectSessions = sessionsForProject(projectId);
  return Boolean(
    (props.initialLoading || props.loadingProjectIds?.includes(projectId)) &&
    !projectSessions.length,
  );
}

function isProjectCollapsed(projectId: string) {
  return collapsedProjects.value[projectId] ?? false;
}

function toggleProjectCollapse(projectId: string) {
  const nextCollapsed = !isProjectCollapsed(projectId);
  collapsedProjects.value = {
    ...collapsedProjects.value,
    [projectId]: nextCollapsed,
  };
  if (!nextCollapsed) emit("project-expanded", projectId);
}

function expandProject(projectId: string) {
  if (!isProjectCollapsed(projectId)) return;
  const next = { ...collapsedProjects.value };
  delete next[projectId];
  collapsedProjects.value = next;
  emit("project-expanded", projectId);
}

function activateProject(id: string) {
  toggleProjectCollapse(id);
}

function handleProjectRowClick(id: string, event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  if (
    target?.closest(".project-row-actions, .project-chevron, .tree-action-btn")
  ) {
    return;
  }
  activateProject(id);
}

// ---------------------------------------------------------------------------
// 项目分组（左侧「+ 分组」按钮）
// 数据模型：workspace.json 中 groups 列表 + 项目上的 groupId。
// 未归属任何分组的项目统一展示在「未分组」区域；若一个分组都没有，
// 则保持原有的扁平项目列表（不额外显示「未分组」标题）。
// ---------------------------------------------------------------------------
interface ProjectGroupSection {
  key: string;
  group: ProjectGroup | null;
  name: string;
  projects: WorkspaceProject[];
  showHeader: boolean;
  /**
   * 该区段内是否存在当前选中的会话。
   * 用于给分组标题加一层「弱高亮」，与项目行、会话行的强高亮区分开，
   * 让「分组 → 项目 → 会话」的从属关系在被选中时依然清晰。
   */
  hasActiveSession: boolean;
}

/** 当前选中会话所属的项目 id（无选中会话时为 null）。 */
const activeSessionProjectId = computed<string | null>(() => {
  const sessionId = props.currentSessionId;
  if (!sessionId) return null;
  return (
    props.sessions.find((session) => session.id === sessionId)?.projectId ??
    null
  );
});

const projectGroups = computed<ProjectGroup[]>(() => props.groups ?? []);

/**
 * 分组区段顺序：未分组在前，自定义分组按创建顺序追加在其后。
 * 这样点击「+ 分组」后，新的分组项会出现在列表底部（现有项目位置不发生跳动）。
 */
const projectGroupSections = computed<ProjectGroupSection[]>(() => {
  const groups = projectGroups.value;
  const projectsByGroup = new Map<string, WorkspaceProject[]>();
  for (const group of groups) projectsByGroup.set(group.id, []);

  const ungrouped: WorkspaceProject[] = [];
  for (const project of props.projects) {
    const bucket = project.groupId
      ? projectsByGroup.get(project.groupId)
      : undefined;
    if (bucket) bucket.push(project);
    else ungrouped.push(project);
  }

  const sections: ProjectGroupSection[] = [];
  const activeProjectId = activeSessionProjectId.value;

  // 没有自定义分组时保持原有扁平列表观感（不显示「未分组」标题）。
  // 有分组时，若未分组项目为空则整段隐藏，避免出现空标题。
  if (ungrouped.length || !groups.length) {
    sections.push({
      key: UNGROUPED_GROUP_KEY,
      group: null,
      name: t("agent.ungroupedProjects"),
      projects: ungrouped,
      showHeader: groups.length > 0,
      hasActiveSession:
        !!activeProjectId && ungrouped.some((p) => p.id === activeProjectId),
    });
  }

  for (const group of groups) {
    const groupProjects = projectsByGroup.get(group.id) ?? [];
    sections.push({
      key: group.id,
      group,
      name: group.name,
      projects: groupProjects,
      showHeader: true,
      // 仅当选中会话确实落在该分组内的项目上时才高亮分组标题。
      hasActiveSession:
        !!activeProjectId &&
        groupProjects.some((p) => p.id === activeProjectId),
    });
  }

  return sections;
});

/**
 * 内容变化（增删项目 / 会话、展开折叠、分组变化）会改变 scrollHeight，
 * 但不会触发 scroll 事件；不主动同步一次，「回到底部」会停在已经到底却仍然显示的错误状态。
 */
watch(
  [
    () => props.projects,
    () => props.sessions,
    collapsedProjects,
    collapsedGroups,
    projectGroupSections,
  ],
  () => {
    void nextTick(() => scheduleTreeScrollButtonsUpdate());
  },
);

function isGroupCollapsed(key: string) {
  return collapsedGroups.value[key] ?? false;
}

function toggleGroupCollapse(key: string) {
  collapsedGroups.value = {
    ...collapsedGroups.value,
    [key]: !isGroupCollapsed(key),
  };
}

/**
 * 点击分组标题行的空白处 → 折叠/展开。
 * 行内的折叠箭头、名称按钮、重命名输入框、右侧操作按钮都各自 stop 了冒泡，
 * 所以这里只需要处理「其它空白区域」。
 */
function handleGroupHeaderClick(section: ProjectGroupSection) {
  // 按下时该行正在重命名 → 这一下只当作「点空白处结束重命名」，不折叠。
  // （blur 落盘先于 click 发生，这时 renamingGroupId 已经被清空，
  //  单靠它判断会误折叠，所以用 mousedown 记下的 key。）
  const pressedDuringRename = groupHeaderRenamePressKey === section.key;
  groupHeaderRenamePressKey = null;
  if (pressedDuringRename) return;
  toggleGroupCollapse(section.key);
}

/** 记录按下位置是否落在「正在重命名」的某一行上。 */
function handleGroupHeaderMousedown(section: ProjectGroupSection) {
  groupHeaderRenamePressKey =
    section.group && renamingGroupId.value === section.group.id
      ? section.key
      : null;
}

/** 分组相关操作的错误文案（主进程抛出的为 i18n key，需要翻译）。 */
function formatGroupError(error: unknown): string {
  return translateError(
    i18n,
    error instanceof Error ? error.message : String(error),
  );
}

function setGroupRenameInputRef(el: unknown) {
  groupRenameInputRef.value = el instanceof HTMLInputElement ? el : null;
}

function setGroupCreateInputRef(el: unknown) {
  groupCreateInputRef.value = el instanceof HTMLInputElement ? el : null;
}

/**
 * 点击「+ 分组」：打开「创建分组」弹窗。
 * 原先是在列表底部预增一个行内 input（容易误触、且列表会跳动），
 * 现在统一走弹窗，确认识别一次点击即完成创建。
 */
function startCreateGroup() {
  if (groupActionSaving.value) return;
  hideButtonTooltip();
  groupError.value = "";
  cancelRenameGroup();
  creatingGroup.value = true;
  creatingGroupName.value = "";
  nextTick(() => {
    const input = groupCreateInputRef.value;
    input?.focus({ preventScroll: true });
    input?.select();
  });
}

/** 无条件关闭「创建分组」弹窗并清掉草稿（提交成功后走这里）。 */
function closeCreateGroup() {
  creatingGroup.value = false;
  creatingGroupName.value = "";
  groupCreateImeComposing.value = false;
  groupCreatePendingCommit.value = false;
  // 弹窗关闭后不要把自己的错误留在左侧项目树里（两处共用 groupError）。
  groupError.value = "";
}

/** 用户主动取消（取消按钮 / Esc / 点遮罩）：保存中不响应，避免请求还在飞的时候关窗。 */
function cancelCreateGroup() {
  if (groupActionSaving.value) return;
  closeCreateGroup();
}

async function commitCreateGroup() {
  if (groupCreateImeComposing.value) {
    groupCreatePendingCommit.value = true;
    return;
  }
  if (!creatingGroup.value || groupActionSaving.value) return;
  const name = creatingGroupName.value.trim();
  // 弹窗内名称为空时不关闭弹窗，也不提交：直接给出「名称不能为空」的提示，
  // 避免用户点了确认却什么都没发生。取消请用「取消」按钮或 Esc。
  if (!name) {
    groupError.value = t("agent.errors.projectGroupNameEmpty");
    return;
  }
  groupError.value = "";
  groupActionSaving.value = true;
  try {
    await bridge.agent.createProjectGroup(name);
    // 新分组默认展开（collapsedGroups 未记录即为展开），无需额外处理折叠状态。
    closeCreateGroup();
    emit("groups-changed");
  } catch (error) {
    groupError.value = formatGroupError(error);
  } finally {
    groupActionSaving.value = false;
  }
}

function startRenameGroup(group: ProjectGroup, event?: Event) {
  event?.stopPropagation();
  if (groupActionSaving.value) return;
  hideButtonTooltip();
  cancelCreateGroup();
  groupError.value = "";
  renamingGroupId.value = group.id;
  renamingGroupName.value = group.name;
  nextTick(() => {
    const input = groupRenameInputRef.value;
    input?.focus({ preventScroll: true });
    input?.select();
  });
}

function cancelRenameGroup() {
  renamingGroupId.value = null;
  renamingGroupName.value = "";
  groupRenameImeComposing.value = false;
  groupRenamePendingCommit.value = false;
}

async function commitRenameGroup() {
  if (groupRenameImeComposing.value) {
    groupRenamePendingCommit.value = true;
    return;
  }
  const groupId = renamingGroupId.value;
  if (!groupId || groupActionSaving.value) return;
  const name = renamingGroupName.value.trim();
  if (!name) {
    cancelRenameGroup();
    return;
  }
  groupActionSaving.value = true;
  try {
    await bridge.agent.renameProjectGroup(groupId, name);
    cancelRenameGroup();
    emit("groups-changed");
  } catch (error) {
    groupError.value = formatGroupError(error);
  } finally {
    groupActionSaving.value = false;
  }
}

function handleGroupRenameEnter(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || groupRenameImeComposing.value) return;
  event.preventDefault();
  void commitRenameGroup();
}

function handleGroupRenameEsc(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || groupRenameImeComposing.value) return;
  event.preventDefault();
  cancelRenameGroup();
}

function handleGroupRenameCompositionEnd() {
  groupRenameImeComposing.value = false;
  if (groupRenamePendingCommit.value) {
    groupRenamePendingCommit.value = false;
    void commitRenameGroup();
  }
}

function handleGroupCreateEnter(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || groupCreateImeComposing.value) return;
  event.preventDefault();
  void commitCreateGroup();
}

function handleGroupCreateEsc(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || groupCreateImeComposing.value) return;
  event.preventDefault();
  cancelCreateGroup();
}

function handleGroupCreateCompositionEnd() {
  groupCreateImeComposing.value = false;
  if (groupCreatePendingCommit.value) {
    groupCreatePendingCommit.value = false;
    void commitCreateGroup();
  }
}

/** 统计某分组内的项目数量（用于删除前的占用校验提示）。 */
function countGroupProjects(groupId: string) {
  return props.projects.filter((project) => project.groupId === groupId).length;
}

/**
 * 请求删除分组：分组内仍有项目时不允许删除，直接弹出提示，
 * 要求先把组内项目移出或删除；仅空分组才进入删除确认弹窗。
 */
function requestDeleteGroup(group: ProjectGroup, event?: Event) {
  event?.stopPropagation();
  if (groupActionSaving.value) return;
  hideButtonTooltip();
  groupError.value = "";

  const count = countGroupProjects(group.id);
  if (count > 0) {
    pendingDeleteGroup.value = null;
    blockedDeleteGroup.value = { name: group.name, count };
    return;
  }

  blockedDeleteGroup.value = null;
  pendingDeleteGroup.value = group;
}

function cancelDeleteGroup() {
  if (groupActionSaving.value) return;
  pendingDeleteGroup.value = null;
  groupError.value = "";
}

function closeBlockedDeleteGroup() {
  blockedDeleteGroup.value = null;
}

/** 确认删除空分组；主进程仍会二次校验（防止期间又有项目被移入）。 */
async function confirmDeleteGroup() {
  const group = pendingDeleteGroup.value;
  if (!group || groupActionSaving.value) return;
  groupActionSaving.value = true;
  try {
    await bridge.agent.deleteProjectGroup(group.id);
    pendingDeleteGroup.value = null;
    if (renamingGroupId.value === group.id) cancelRenameGroup();
    emit("groups-changed");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 主进程二次校验失败（弹窗打开期间又有项目被移入）：转入「无法删除」提示。
    if (message.includes(AgentErrors.PROJECT_GROUP_NOT_EMPTY)) {
      pendingDeleteGroup.value = null;
      blockedDeleteGroup.value = {
        name: group.name,
        count: countGroupProjects(group.id),
      };
      return;
    }
    groupError.value = formatGroupError(error);
  } finally {
    groupActionSaving.value = false;
  }
}

/** 分组标题上的「+」：新增项目并直接归属到该分组。 */
function addProjectToGroup(group: ProjectGroup, event?: Event) {
  event?.stopPropagation();
  hideButtonTooltip();
  emit("add-project", group.id);
}

const movingProject = computed<WorkspaceProject | null>(() =>
  movingProjectId.value
    ? (props.projects.find((project) => project.id === movingProjectId.value) ??
      null)
    : null,
);

function openMoveProjectGroupDialog(project: WorkspaceProject, event?: Event) {
  event?.stopPropagation();
  if (groupActionSaving.value) return;
  hideButtonTooltip();
  movingProjectId.value = project.id;
  movingProjectTargetGroupId.value = project.groupId ?? "";
  movingProjectError.value = "";
}

function closeMoveProjectGroupDialog() {
  if (movingProjectSaving.value) return;
  movingProjectId.value = null;
  movingProjectTargetGroupId.value = "";
  movingProjectError.value = "";
}

async function confirmMoveProjectGroup() {
  const project = movingProject.value;
  if (!project || movingProjectSaving.value) return;
  const targetGroupId = movingProjectTargetGroupId.value;
  if ((project.groupId ?? "") === targetGroupId) {
    closeMoveProjectGroupDialog();
    return;
  }
  movingProjectSaving.value = true;
  movingProjectError.value = "";
  try {
    await bridge.agent.setProjectGroup(project.id, targetGroupId || null);
    // 目标分组确保展开，否则用户看不到刚移入的项目。
    if (targetGroupId) {
      collapsedGroups.value = {
        ...collapsedGroups.value,
        [targetGroupId]: false,
      };
    }
    movingProjectId.value = null;
    movingProjectTargetGroupId.value = "";
    emit("groups-changed");
  } catch (error) {
    movingProjectError.value = formatGroupError(error);
  } finally {
    movingProjectSaving.value = false;
  }
}

function onSelectSession(id: string) {
  closeSessionContextMenu();
  if (editingTarget.value || renamingSessionId.value) return;
  const meta = props.sessions.find((s) => s.id === id);
  if (meta) {
    expandProject(meta.projectId);
  }
  emit("select-session", id);
}

function setRenameInputRef(el: unknown) {
  renameInputRef.value = el instanceof HTMLInputElement ? el : null;
}

function startInlineRenameSession(session: AgentSessionMeta, event?: Event) {
  event?.stopPropagation();
  // 重命名只改标题元数据，不影响正在进行的回合，因此模型生成中也允许双击改名。
  hideButtonTooltip();
  renamingSessionId.value = session.id;
  renamingTitle.value = sessionTitleForEdit(session.title);
  nextTick(() => {
    const input = renameInputRef.value;
    input?.focus({ preventScroll: true });
    input?.select();
  });
}

function cancelInlineRenameSession() {
  renamingSessionId.value = null;
  renamingTitle.value = "";
  imeComposing.value = false;
  pendingSessionRenameCommit.value = false;
}

async function commitInlineRenameSession() {
  if (imeComposing.value) {
    pendingSessionRenameCommit.value = true;
    return;
  }
  const id = renamingSessionId.value;
  if (!id) return;
  const title = renamingTitle.value.trim();
  if (!title) {
    cancelInlineRenameSession();
    return;
  }
  try {
    const renamedSession = await bridge.agent.renameSession(id, title);
    emit("sessions-changed", renamedSession);
  } finally {
    cancelInlineRenameSession();
  }
}

function isImeComposingEvent(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

function handleInlineRenameEnter(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || imeComposing.value) return;
  event.preventDefault();
  void commitInlineRenameSession();
}

function handleInlineRenameEsc(event: KeyboardEvent) {
  if (isImeComposingEvent(event) || imeComposing.value) return;
  event.preventDefault();
  cancelInlineRenameSession();
}

function handleInlineRenameCompositionEnd() {
  imeComposing.value = false;
  if (pendingSessionRenameCommit.value) {
    pendingSessionRenameCommit.value = false;
    void commitInlineRenameSession();
  }
}

const movingSession = computed(() =>
  movingSessionId.value
    ? (props.sessions.find((session) => session.id === movingSessionId.value) ??
      null)
    : null,
);

const movableTargetProjects = computed(() => {
  const currentProjectId = movingSession.value?.projectId;
  return props.projects.filter((project) => project.id !== currentProjectId);
});

const editingTitle = computed(() => {
  if (!editingTarget.value) return "";
  return editingTarget.value.type === "project"
    ? t("agent.editProject")
    : t("agent.editSession");
});

const editingNameLabel = computed(() => {
  if (!editingTarget.value) return t("agent.projectName");
  return editingTarget.value.type === "project"
    ? t("agent.projectName")
    : t("agent.sessionName");
});

const editDescriptionPreviewHtml = computed(() =>
  renderMarkdown(editDescription.value),
);

function sessionTitleForEdit(title: string) {
  return translateSessionTitle(i18n, title);
}

function startRenameProject(project: WorkspaceProject, event?: Event) {
  event?.stopPropagation();
  // 与会话重命名保持一致：重命名只改元数据，不影响正在进行的回合，因此生成中也允许编辑。
  hideButtonTooltip();
  editingTarget.value = { type: "project", id: project.id };
  editName.value = project.name;
  editRootPath.value = project.rootPath;
  editDescription.value = project.description ?? "";
  // git 地址是项目自带字段（存在项目元信息库中），与项目目录里的 .git 无关。
  editGitRemoteUrl.value = "";
  editProjectPathMissing.value = false;
  editGitPullBusy.value = false;
  editProjectIsGitRepo.value = null;
  editProjectHasLocalGit.value = null;
  // 复位「配置git」弹窗（不做 busy 拦截：这是重新进入编辑的初始化）。
  gitInitDialogOpen.value = false;
  gitInitAddress.value = "";
  gitInitError.value = "";
  // 复位「删除git配置」弹窗，避免上一次的确认框残留到另一个项目上。
  gitRemoveDialogOpen.value = false;
  gitRemoveError.value = "";
  editError.value = "";
  // 恢复入口只取决于「项目已保存的路径」是否存在，与路径输入框里的草稿无关：
  // 拉取动作落点就是项目路径，用草稿判断会让人误以为会拉到刚输入的新目录。
  const savedRootPath = project.rootPath;
  void loadEditGitRemote(project.id, savedRootPath);
}

/**
 * 读取项目 git 地址（只读），并顺带探测「项目已保存的路径」是否还存在。
 * 主进程只查 SQLite 中记录的项目字段，不回源 .git，因此这里的刷新只是
 * 让展示值与库中记录保持一致。
 * 请求返回时若弹窗已关闭或已切到别的项目，直接丢弃结果，避免把旧数据写进当前弹窗。
 */
async function loadEditGitRemote(projectId: string, savedRootPath: string) {
  editGitRemoteLoading.value = true;
  try {
    const url = await bridge.agent.getProjectGitRemote(projectId);
    if (!isStillEditingProject(projectId)) return;
    editGitRemoteUrl.value = url || "";
  } catch (error) {
    if (!isStillEditingProject(projectId)) return;
    // 读取失败不阻塞编辑：只留空展示，不影响名称/路径/描述的保存。
    editGitRemoteUrl.value = "";
    console.warn("读取项目 git 地址失败：", error);
  } finally {
    if (isStillEditingProject(projectId)) {
      editGitRemoteLoading.value = false;
    }
  }
  await refreshEditProjectPathMissing(projectId, savedRootPath);
  await refreshEditProjectGitRepo(projectId, savedRootPath);
}

/**
 * 探测「项目已保存的路径」的 git 状态：是否为仓库、本目录是否自带 .git。
 *
 * 两个值决定 git 地址右侧的入口，且严格互补：
 * - hasLocalGit=true → 「删除git配置」（本目录自己就有 .git，删得到东西）；
 * - isRepo=false → 「配置git」（git 眼里这不是仓库，需要用户补一次初始化）；
 * 父级目录是仓库、本目录只是普通子目录时：isRepo=true 而 hasLocalGit=false，
 * 两个入口都不出现——既没有可删的配置，也不该往父仓库里塞 .git。
 *
 * 探测失败按 null 处理（不显示入口），避免把「读不到」误判成「不是仓库」。
 */
async function refreshEditProjectGitRepo(projectId: string, savedRootPath: string) {
  if (!savedRootPath.trim()) {
    if (isStillEditingProject(projectId)) {
      editProjectIsGitRepo.value = null;
      editProjectHasLocalGit.value = null;
    }
    return;
  }
  try {
    const result = await bridge.agent.getProjectLocalGitState(projectId);
    if (!isStillEditingProject(projectId)) return;
    editProjectIsGitRepo.value = result.isRepo;
    editProjectHasLocalGit.value = result.hasLocalGit;
  } catch (error) {
    if (isStillEditingProject(projectId)) {
      editProjectIsGitRepo.value = null;
      editProjectHasLocalGit.value = null;
    }
    console.warn("探测项目 Git 状态失败：", error);
  }
}

/** 弹窗是否仍停在同一个项目上（用于丢弃过期异步结果）。 */
function isStillEditingProject(projectId: string) {
  return (
    editingTarget.value?.type === "project" && editingTarget.value.id === projectId
  );
}

/**
 * 重新探测项目已保存的路径是否存在。
 * 探测失败按「存在」处理：宁可少显示一个恢复按钮，也不要因为一次 IO 失败就
 * 让用户看到误导性的入口。
 */
async function refreshEditProjectPathMissing(projectId: string, savedRootPath: string) {
  const target = savedRootPath.trim();
  if (!target) {
    if (isStillEditingProject(projectId)) editProjectPathMissing.value = false;
    return;
  }
  try {
    const exists = await bridge.app.projectPathExists(target);
    if (!isStillEditingProject(projectId)) return;
    editProjectPathMissing.value = !exists;
  } catch (error) {
    if (isStillEditingProject(projectId)) editProjectPathMissing.value = false;
    console.warn("探测项目路径失败：", error);
  }
}

/**
 * 项目路径已不存在时，打开本机终端执行 git clone 把项目拉回来。
 *
 * 这里只负责「把命令交给终端」，真正的克隆在用户自己的终端里跑：
 * 进度、私有库账号密码 / SSH 口令等交互都由终端接管，应用不再等待克隆结果，
 * 因此成功提示是「已开始拉取」而非「已拉取完成」，目录也不会立刻消失对应的恢复入口。
 */
async function pullProjectGitRepository() {
  const target = editingTarget.value;
  if (target?.type !== "project" || editGitPullBusy.value) return;
  editGitPullBusy.value = true;
  editError.value = "";
  try {
    const result = await bridge.agent.pullProjectGitRemote(target.id);
    toast.show(t("agent.gitAddressPullStarted", { path: result.path }), "success");
    // 不重新探测路径、不通知父级刷新：此刻 clone 才刚开始，目录通常尚未出现。
    // 让恢复按钮继续留在原地，用户可据此判断「还没好」；刷新发生在弹窗下次打开时。
  } catch (error) {
    // 失败信息要落在用户当时看的那个弹窗里；弹窗已被关掉就静默丢弃，不再打扰。
    if (isStillEditingProject(target.id)) editError.value = formatGroupError(error);
  } finally {
    editGitPullBusy.value = false;
  }
}

/** 「拉取git仓库」按钮文案：命令已交给终端后不再有百分比，只有发送中的瞬时状态。 */
const editGitPullButtonText = computed(() => {
  if (!editGitPullBusy.value) return t("agent.gitAddressPull");
  return t("agent.gitAddressPulling");
});

/** 「配置git」入口是否出现：项目目录当前不是 Git 仓库（且路径确实存在）。 */
const canInitProjectGit = computed(
  () => editProjectIsGitRepo.value === false && !editProjectPathMissing.value,
);

/**
 * 「删除git配置」入口是否出现：项目目录自己带着 .git（且路径确实存在）。
 * 只看 hasLocalGit：父级目录是仓库时本目录没有可删的配置，不该给这个入口。
 */
const canRemoveProjectGit = computed(
  () => editProjectHasLocalGit.value === true && !editProjectPathMissing.value,
);

function openGitRemoveDialog() {
  if (!editingTarget.value || editingTarget.value.type !== "project") return;
  gitRemoveDialogOpen.value = true;
  gitRemoveError.value = "";
}

function closeGitRemoveDialog() {
  if (gitRemoveBusy.value) return;
  gitRemoveDialogOpen.value = false;
  gitRemoveError.value = "";
}

/**
 * 确认「删除git配置」：主进程移除项目目录里的 .git，并清空项目 git 地址字段。
 *
 * 与「删除项目」不同，这里不动工作区文件、不动项目记录，因此成功后只刷新弹窗内的
 * 展示（git 地址回到未获取、入口切回「配置git」），并通知父级刷新 Git 树摘要；
 * 用户需要时还能继续改名称 / 描述再点「确认」。
 */
async function confirmGitRemoveDialog() {
  const target = editingTarget.value;
  if (target?.type !== "project" || gitRemoveBusy.value) return;
  gitRemoveBusy.value = true;
  gitRemoveError.value = "";
  try {
    const result = await bridge.agent.removeProjectGitRepository(target.id);
    if (isStillEditingProject(target.id)) {
      editGitRemoteUrl.value = "";
      editProjectIsGitRepo.value = false;
      editProjectHasLocalGit.value = false;
      gitRemoveDialogOpen.value = false;
    }
    toast.show(t("agent.gitRemoveDone"), "success");
    emit("projects-changed", result.project);
  } catch (error) {
    gitRemoveError.value = formatGroupError(error);
  } finally {
    gitRemoveBusy.value = false;
  }
}

function openGitInitDialog() {
  if (!editingTarget.value || editingTarget.value.type !== "project") return;
  gitInitDialogOpen.value = true;
  // 预填已记录的地址（历史项目可能只有地址没有 .git），用户可直接确认。
  gitInitAddress.value = editGitRemoteUrl.value;
  gitInitError.value = "";
}

function closeGitInitDialog() {
  if (gitInitBusy.value) return;
  gitInitDialogOpen.value = false;
  gitInitAddress.value = "";
  gitInitError.value = "";
}

/** 输入框回车提交：中文输入法选词时的回车不能当作「确定」（与其它弹窗保持一致）。 */
function handleGitInitAddressEnter(event: KeyboardEvent) {
  if (isImeComposingEvent(event)) return;
  event.preventDefault();
  void submitGitInitDialog();
}

/**
 * 提交「配置git」：主进程就地 git init + 配置 origin，成功后项目即成为 Git 仓库。
 *
 * 成功后只刷新弹窗内的展示（git 地址与仓库判定），不关闭「编辑项目」弹窗：
 * 用户可能还想顺手改名称 / 描述再点「确认」，刷新父级列表也交给父级的 projects-changed。
 */
async function submitGitInitDialog() {
  const target = editingTarget.value;
  if (target?.type !== "project" || gitInitBusy.value) return;
  const address = gitInitAddress.value.trim();
  if (!address) {
    gitInitError.value = t("agent.errors.projectGitInitUrlRequired");
    return;
  }
  gitInitBusy.value = true;
  gitInitError.value = "";
  try {
    const result = await bridge.agent.initProjectGitRepository(target.id, address);
    if (isStillEditingProject(target.id)) {
      editGitRemoteUrl.value = address;
      editProjectIsGitRepo.value = true;
      editProjectHasLocalGit.value = true;
      gitInitDialogOpen.value = false;
      gitInitAddress.value = "";
    }
    toast.show(t("agent.gitInitDone"), "success");
    emit("projects-changed", result.project);
  } catch (error) {
    gitInitError.value = formatGroupError(error);
  } finally {
    gitInitBusy.value = false;
  }
}

function startRenameSession(session: AgentSessionMeta, event?: Event) {
  event?.stopPropagation();
  // 与双击行内重命名保持一致：生成中同样允许编辑会话名称。
  hideButtonTooltip();
  editingTarget.value = { type: "session", id: session.id };
  editName.value = sessionTitleForEdit(session.title);
  editRootPath.value = "";
  editDescription.value = session.description ?? "";
  editError.value = "";
}

function openMoveSessionDialog(session: AgentSessionMeta, event?: Event) {
  event?.stopPropagation();
  // 仅当该会话自身正在生成时禁止迁移；其它会话进行中不影响本会话。
  if (isSessionGenerating(session.id)) return;
  closeSessionContextMenu();
  hideButtonTooltip();
  movingSessionId.value = session.id;
  movingTargetProjectId.value =
    props.projects.find((project) => project.id !== session.projectId)?.id ??
    "";
  moveSessionError.value = "";
}

function openSessionContextMenu(session: AgentSessionMeta, event: MouseEvent) {
  if (renamingSessionId.value === session.id || editingTarget.value) return;
  event.preventDefault();
  event.stopPropagation();
  sessionContextMenu.value = {
    visible: true,
    session,
    x: Math.min(event.clientX, window.innerWidth - 190),
    y: Math.min(event.clientY, window.innerHeight - 72),
  };
}

function closeMoveSessionDialog() {
  if (movingSessionSaving.value) return;
  movingSessionId.value = null;
  movingTargetProjectId.value = "";
  moveSessionError.value = "";
}

async function confirmMoveSession() {
  const session = movingSession.value;
  const targetProjectId = movingTargetProjectId.value;
  if (!session || !targetProjectId || targetProjectId === session.projectId)
    return;
  movingSessionSaving.value = true;
  moveSessionError.value = "";
  try {
    const moved = await bridge.agent.moveSessionToProject(
      session.id,
      targetProjectId,
    );
    expandProject(targetProjectId);
    emit("session-moved", moved, session.projectId, targetProjectId);
    movingSessionId.value = null;
    movingTargetProjectId.value = "";
  } catch (error) {
    moveSessionError.value =
      error instanceof Error ? error.message : String(error);
  } finally {
    movingSessionSaving.value = false;
  }
}

function closeEditDialog() {
  editingTarget.value = null;
  editName.value = "";
  editRootPath.value = "";
  editDescription.value = "";
  editGitRemoteUrl.value = "";
  editGitRemoteLoading.value = false;
  editProjectPathMissing.value = false;
  editGitPullBusy.value = false;
  editProjectIsGitRepo.value = null;
  editProjectHasLocalGit.value = null;
  // 关闭编辑弹窗时强制定位回「配置git」弹窗的初始态（不因 busy 拒绝关闭）。
  gitInitDialogOpen.value = false;
  gitInitAddress.value = "";
  gitInitError.value = "";
  // 「删除git配置」弹窗同理：强制定位回初始态。
  gitRemoveDialogOpen.value = false;
  gitRemoveError.value = "";
  editError.value = "";
}

async function confirmEditDialog() {
  const target = editingTarget.value;
  if (!target) return;
  const name = editName.value.trim();
  if (!name) {
    editError.value =
      target.type === "project"
        ? t("agent.errors.projectNameEmpty")
        : t("agent.errors.sessionTitleEmpty");
    return;
  }

  const description = editDescription.value.trim();
  const rootPath = editRootPath.value.trim();
  if (target.type === "project" && !rootPath) {
    editError.value = t("agent.errors.projectRootRequired");
    return;
  }

  try {
    if (target.type === "project") {
      const project = await bridge.agent.renameProject(
        target.id,
        name,
        description,
        rootPath,
      );
      emit("projects-changed", project);
    } else {
      const session = await bridge.agent.renameSession(
        target.id,
        name,
        description,
      );
      emit("sessions-changed", session);
    }
    closeEditDialog();
  } catch (error) {
    editError.value = error instanceof Error ? error.message : String(error);
  }
}

async function pickEditProjectRootPath() {
  try {
    const selected = await bridge.app.pickDirectory(
      editRootPath.value || undefined,
    );
    if (!selected) return;
    editRootPath.value = selected;
    // 用户刚选中的目录必然存在，恢复入口随即失效；这里直接置 false，
    // 不再多打一次 IPC 去确认一个对话框刚刚返回的路径。
    editProjectPathMissing.value = false;
  } catch (error) {
    editError.value = error instanceof Error ? error.message : String(error);
  }
}

async function insertLocalImagesToEditDescription(
  resultsPromise: Promise<Array<{ markdown: string }>>,
) {
  try {
    const results = await resultsPromise;
    if (!results.length) return;
    editDescription.value = insertTextAtTextarea(
      editDescriptionTextareaRef.value,
      editDescription.value,
      markdownImageBlock(results),
    );
  } catch (error) {
    editError.value = error instanceof Error ? error.message : String(error);
  }
}

function handleEditDescriptionPaste(event: ClipboardEvent) {
  const hasImage = Array.from(event.clipboardData?.items ?? []).some(
    (item) => item.kind === "file" && item.type.startsWith("image/"),
  );
  if (!hasImage) return;
  event.preventDefault();
  void insertLocalImagesToEditDescription(
    saveMarkdownImagesFromClipboard(event),
  );
}

function handleEditDescriptionDrop(event: DragEvent) {
  const hasImage = Array.from(event.dataTransfer?.files ?? []).some((file) =>
    file.type.startsWith("image/"),
  );
  if (!hasImage) return;
  event.preventDefault();
  void insertLocalImagesToEditDescription(saveMarkdownImagesFromDrop(event));
}

function isSafeHttpUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function handleEditDescriptionPreviewClick(event: MouseEvent) {
  const root = event.currentTarget as HTMLElement | null;
  if (!root) return;

  const img = (event.target as HTMLElement).closest("img");
  if (img && root.contains(img)) {
    const src = img.getAttribute("src");
    if (!src) return;
    event.preventDefault();
    openImagePreview(imageItemFromSrc(src, img.getAttribute("alt") || "image"));
    return;
  }

  // 链接一律交给系统默认浏览器打开，避免在 Electron 窗口内直接跳转。
  const anchor = (event.target as HTMLElement).closest("a");
  if (!anchor || !root.contains(anchor)) return;

  event.preventDefault();
  event.stopPropagation();

  const href = anchor.getAttribute("href");
  if (!href || !isSafeHttpUrl(href)) return;

  void bridge.app.openExternal(href);
}

function handleEditNameEnter(event: KeyboardEvent) {
  if (isImeComposingEvent(event)) return;
  event.preventDefault();
  void confirmEditDialog();
}

function handleEditDialogKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && !isImeComposingEvent(event)) {
    event.preventDefault();
    closeEditDialog();
  }
}

function cancelHideProjectHintTooltip() {
  if (hideProjectHintTimer) {
    clearTimeout(hideProjectHintTimer);
    hideProjectHintTimer = null;
  }
}

/**
 * 项目行悬浮提示：把「项目介绍」和「技能提示」合并到同一个浮层里纵向展示。
 * 两者共用一个定位锚点（项目行右侧中点），因此不会出现两个浮层互相覆盖的情况；
 * 介绍为空时只显示技能提示，技能提示被关闭后只显示介绍，都没有则整体不显示。
 */
function showProjectHintTooltip(event: Event, project: WorkspaceProject) {
  if (editingTarget.value) return;
  const description = project.description?.trim() ?? "";
  const skillHint = projectSkillsHintDismissed.value
    ? ""
    : t("agent.projectSkillsHint");
  if (!description && !skillHint) {
    hideProjectHintTooltip();
    return;
  }
  cancelHideProjectHintTooltip();
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  const row = target.closest(".project-row");
  if (!(row instanceof HTMLElement)) return;
  const rowRect = row.getBoundingClientRect();
  projectHintTooltip.value = {
    description,
    skillHint,
    x: rowRect.right + 12,
    y: rowRect.top + rowRect.height / 2,
  };
}

function hideProjectHintTooltip() {
  cancelHideProjectHintTooltip();
  hideProjectHintTimer = setTimeout(() => {
    projectHintTooltip.value = null;
  }, 160);
}

function keepProjectHintTooltip() {
  cancelHideProjectHintTooltip();
}

function dismissProjectSkillsHint() {
  projectSkillsHintDismissed.value = true;
  localStorage.setItem(PROJECT_SKILLS_HINT_DISMISSED_KEY, "1");
  projectHintTooltip.value = null;
}

/** 排序弹窗内的项目区段：与侧栏一致——未分组在前，自定义分组按草稿顺序排列。 */
interface ProjectSortSection {
  key: string;
  group: ProjectGroup | null;
  name: string;
  projects: WorkspaceProject[];
  /** 存在自定义分组时才需要小标题区分「未分组」，否则维持原有扁平观感。 */
  showTitle: boolean;
}

const projectSortSections = computed<ProjectSortSection[]>(() => {
  const groups = projectSortGroupDraft.value;
  const projectsByGroup = new Map<string, WorkspaceProject[]>();
  for (const group of groups) projectsByGroup.set(group.id, []);

  const ungrouped: WorkspaceProject[] = [];
  for (const project of projectSortDraft.value) {
    const bucket = project.groupId
      ? projectsByGroup.get(project.groupId)
      : undefined;
    if (bucket) bucket.push(project);
    else ungrouped.push(project);
  }

  const sections: ProjectSortSection[] = [];
  if (ungrouped.length || !groups.length) {
    sections.push({
      key: UNGROUPED_GROUP_KEY,
      group: null,
      name: t("agent.ungroupedProjects"),
      projects: ungrouped,
      showTitle: groups.length > 0,
    });
  }

  for (const group of groups) {
    sections.push({
      key: group.id,
      group,
      name: group.name,
      projects: projectsByGroup.get(group.id) ?? [],
      showTitle: true,
    });
  }

  return sections;
});

function openProjectSortDialog() {
  if (props.currentConversationBusy || projectSortSaving.value) return;
  projectSortDraft.value = props.projects.map((project) => ({ ...project }));
  projectSortGroupDraft.value = projectGroups.value.map((group) => ({
    ...group,
  }));
  projectSortError.value = "";
  projectSortOpen.value = true;
}

function closeProjectSortDialog() {
  if (projectSortSaving.value) return;
  projectSortOpen.value = false;
  projectSortError.value = "";
  draggingProjectId.value = null;
  lastProjectSortDragOverId.value = null;
  draggingSortGroupId.value = null;
  lastProjectSortGroupDragOverId.value = null;
}

/**
 * 项目在排序草稿中归属的分组 key。
 * 与侧栏一致：groupId 指向草稿中不存在的分组时按「未分组」处理。
 */
function projectSortGroupKey(project: WorkspaceProject): string | null {
  if (!project.groupId) return null;
  return projectSortGroupDraft.value.some(
    (group) => group.id === project.groupId,
  )
    ? project.groupId
    : null;
}

/**
 * 按分组重排项目：只用新顺序填充该分组原本占用的槽位，
 * 这样组内排序不会打乱其它分组在全局顺序中的位置。
 */
function applyProjectSortSectionOrder(
  groupKey: string | null,
  orderedIds: string[],
) {
  const next = [...projectSortDraft.value];
  const slots: number[] = [];
  next.forEach((project, index) => {
    if (projectSortGroupKey(project) === groupKey) slots.push(index);
  });
  if (slots.length !== orderedIds.length) return;
  const projectsById = new Map(next.map((project) => [project.id, project]));
  slots.forEach((slot, index) => {
    const project = projectsById.get(orderedIds[index] ?? "");
    if (project) next[slot] = project;
  });
  projectSortDraft.value = next;
}

/** 区段内上 / 下移一个项目。 */
function moveProjectInSortDraft(
  sectionKey: string,
  index: number,
  offset: -1 | 1,
) {
  const section = projectSortSections.value.find(
    (item) => item.key === sectionKey,
  );
  if (!section) return;
  const targetIndex = index + offset;
  if (targetIndex < 0 || targetIndex >= section.projects.length) return;
  const orderedIds = section.projects.map((project) => project.id);
  const [movedId] = orderedIds.splice(index, 1);
  if (!movedId) return;
  orderedIds.splice(targetIndex, 0, movedId);
  applyProjectSortSectionOrder(section.group?.id ?? null, orderedIds);
}

function moveGroupInSortDraft(index: number, offset: -1 | 1) {
  const targetIndex = index + offset;
  if (targetIndex < 0 || targetIndex >= projectSortGroupDraft.value.length)
    return;
  const next = [...projectSortGroupDraft.value];
  const [group] = next.splice(index, 1);
  if (!group) return;
  next.splice(targetIndex, 0, group);
  projectSortGroupDraft.value = next;
}

/** 分组在草稿中的下标（用于上下箭头禁用态判断）。 */
function projectSortGroupIndex(groupId: string) {
  return projectSortGroupDraft.value.findIndex((group) => group.id === groupId);
}

function handleSortGroupDragStart(groupId: string, event: DragEvent) {
  if (projectSortSaving.value) return;
  draggingSortGroupId.value = groupId;
  lastProjectSortGroupDragOverId.value = null;
  event.dataTransfer?.setData("text/plain", groupId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}

function handleSortGroupDragOver(groupId: string, event: DragEvent) {
  event.preventDefault();
  if (
    projectSortSaving.value ||
    !draggingSortGroupId.value ||
    draggingSortGroupId.value === groupId
  )
    return;
  if (lastProjectSortGroupDragOverId.value === groupId) return;
  const fromIndex = projectSortGroupDraft.value.findIndex(
    (group) => group.id === draggingSortGroupId.value,
  );
  const targetIndex = projectSortGroupDraft.value.findIndex(
    (group) => group.id === groupId,
  );
  if (fromIndex < 0 || targetIndex < 0) return;
  lastProjectSortGroupDragOverId.value = groupId;
  const next = [...projectSortGroupDraft.value];
  const [group] = next.splice(fromIndex, 1);
  if (!group) return;
  next.splice(targetIndex, 0, group);
  projectSortGroupDraft.value = next;
}

function handleSortGroupDragEnd() {
  draggingSortGroupId.value = null;
  lastProjectSortGroupDragOverId.value = null;
}

function handleProjectSortDragStart(projectId: string, event: DragEvent) {
  if (projectSortSaving.value) return;
  draggingProjectId.value = projectId;
  lastProjectSortDragOverId.value = null;
  event.dataTransfer?.setData("text/plain", projectId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}

function handleProjectSortDragOver(projectId: string, event: DragEvent) {
  if (
    projectSortSaving.value ||
    !draggingProjectId.value ||
    draggingProjectId.value === projectId
  )
    return;
  const dragging = projectSortDraft.value.find(
    (project) => project.id === draggingProjectId.value,
  );
  const target = projectSortDraft.value.find(
    (project) => project.id === projectId,
  );
  if (!dragging || !target) return;
  const groupKey = projectSortGroupKey(dragging);
  // 拖拽只改变顺序，不改变归属：跨分组拖拽直接忽略（不 preventDefault，
  // 让光标显示为禁止放置），避免出现「拖到别的分组却仍留在原分组」的错位观感。
  if (projectSortGroupKey(target) !== groupKey) return;
  event.preventDefault();
  if (lastProjectSortDragOverId.value === projectId) return;
  lastProjectSortDragOverId.value = projectId;
  const orderedIds = projectSortDraft.value
    .filter((project) => projectSortGroupKey(project) === groupKey)
    .map((project) => project.id);
  const fromIndex = orderedIds.indexOf(dragging.id);
  const targetIndex = orderedIds.indexOf(target.id);
  if (fromIndex < 0 || targetIndex < 0) return;
  const [movedId] = orderedIds.splice(fromIndex, 1);
  if (!movedId) return;
  orderedIds.splice(targetIndex, 0, movedId);
  applyProjectSortSectionOrder(groupKey, orderedIds);
}

function handleProjectSortDragEnd() {
  draggingProjectId.value = null;
  lastProjectSortDragOverId.value = null;
}

async function saveProjectSort() {
  if (projectSortSaving.value) return;
  projectSortSaving.value = true;
  projectSortError.value = "";
  try {
    // 直接沿用草稿的全局顺序落盘：组内排序只重排该分组占用的槽位，
    // 不会打乱其它分组项目的相对位置。
    const projects = await bridge.agent.reorderProjects(
      projectSortDraft.value.map((project) => project.id),
    );
    const currentGroupIds = projectGroups.value
      .map((group) => group.id)
      .join("|");
    const nextGroupIds = projectSortGroupDraft.value
      .map((group) => group.id)
      .join("|");
    const groupsReordered =
      nextGroupIds !== "" && nextGroupIds !== currentGroupIds;
    // 分组顺序没变时不写盘，避免多余的一次 IPC 与磁盘写入。
    if (groupsReordered) {
      await bridge.agent.reorderProjectGroups(
        projectSortGroupDraft.value.map((group) => group.id),
      );
    }
    // 两个事件都会让父级重新拉取整个工作区，因此只发其中一个，避免重复请求。
    if (groupsReordered) emit("groups-changed");
    else emit("projects-changed", projects[0]);
    projectSortOpen.value = false;
    draggingProjectId.value = null;
    lastProjectSortDragOverId.value = null;
    draggingSortGroupId.value = null;
    lastProjectSortGroupDragOverId.value = null;
  } catch (error) {
    projectSortError.value =
      error instanceof Error ? error.message : String(error);
  } finally {
    projectSortSaving.value = false;
  }
}

/**
 * 展开某个项目并把它下面的会话列表「露出来」。
 * 用于后台数据变更（如定时任务新建会话）后，把用户还没看到的新会话展示出来：
 * - 若该项目所在分组处于折叠态，先展开分组（否则项目行本身被 v-show 隐藏）；
 * - 再展开项目自身的会话子树。
 * 幂等：已经展开时不产生任何状态变更，也不会重复触发 project-expanded。
 */
function revealProjectSessions(projectId: string) {
  if (!projectId) return;
  const groupId = props.projects.find((p) => p.id === projectId)?.groupId;
  if (groupId && isGroupCollapsed(groupId)) {
    collapsedGroups.value = { ...collapsedGroups.value, [groupId]: false };
  }
  expandProject(projectId);
}

/**
 * 展开目标会话所在的项目 / 分组，并把它滚进项目树可视区。
 *
 * 用于从会话区之外的入口（如右上角「会话执行完成」提示）跳回某条会话：
 * 只切 session 而不动左侧列表时，目标行可能还在折叠的项目里、或者滚出了视野，
 * 用户会「跳过去了却找不到它在哪」。
 *
 * behavior 默认平滑滚动；首次进入 ai-agent 自动选中会话时传 "auto"，
 * 让列表直接定位到该行，而不是开屏先看到一段滚动动画。
 */
function revealSession(
  sessionId: string,
  behavior: ScrollBehavior = "smooth",
) {
  if (!sessionId) return;
  const meta = props.sessions.find((session) => session.id === sessionId);
  if (!meta) return;
  revealProjectSessions(meta.projectId);
  scheduleScrollToSession(sessionId, behavior);
}

defineExpose({ revealProjectSessions, revealSession });
</script>

<template>
  <aside class="sidebar">
    <FloatingTooltip :tooltip="buttonTooltip" />

    <!-- 快捷项：新建会话 / 定时任务 / 重要数据 / SKILL / MCP / 插件市场 -->
    <nav class="quick-actions">
      <button
        type="button"
        class="quick-action-item"
        :class="{ disabled: !activeProjectId }"
        :disabled="!activeProjectId"
        :aria-label="t('agent.quickNewChat')"
        @click="handleQuickNewChat"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <path
              fill="currentColor"
              d="M7.25 3.25h1.5v3.5h3.5v1.5h-3.5v3.5h-1.5v-3.5h-3.5v-1.5h3.5v-3.5z"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{ t("agent.quickNewChat") }}</span>
      </button>
      <button
        type="button"
        class="quick-action-item"
        :aria-label="t('agent.quickScheduledTasks')"
        @click="emit('open-settings-section', 'scheduledTasks')"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <circle
              cx="8"
              cy="8"
              r="5.6"
              stroke="currentColor"
              stroke-width="1.25"
            />
            <path
              d="M8 4.9V8l2.2 1.4"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{
          t("agent.quickScheduledTasks")
        }}</span>
      </button>
      <button
        type="button"
        class="quick-action-item"
        :aria-label="t('agent.quickDataRecords')"
        @click="emit('open-settings-section', 'dataRecords')"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <ellipse
              cx="8"
              cy="4"
              rx="4.6"
              ry="1.9"
              stroke="currentColor"
              stroke-width="1.2"
            />
            <path
              d="M3.4 4v8c0 1.05 2.06 1.9 4.6 1.9s4.6-.85 4.6-1.9V4"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
            />
            <path
              d="M3.4 8c0 1.05 2.06 1.9 4.6 1.9s4.6-.85 4.6-1.9"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{ t("agent.quickDataRecords") }}</span>
      </button>
      <button
        type="button"
        class="quick-action-item"
        :aria-label="t('agent.quickSkills')"
        @click="emit('open-settings-section', 'skills')"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <path
              d="M8 2.2 9.5 6l3.8 1.5L9.5 9 8 12.8 6.5 9 2.7 7.5 6.5 6 8 2.2Z"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{ t("agent.quickSkills") }}</span>
      </button>
      <button
        type="button"
        class="quick-action-item"
        :aria-label="t('agent.quickMcpServices')"
        @click="emit('open-settings-section', 'mcpServices')"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <path
              d="M5.4 2.8v2.4M10.6 2.8v2.4"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
            />
            <rect
              x="3.2"
              y="5.2"
              width="9.6"
              height="4.3"
              rx="1.3"
              stroke="currentColor"
              stroke-width="1.25"
            />
            <path
              d="M8 9.5v3.7"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
            />
            <path
              d="M6.3 13.2h3.4"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{ t("agent.quickMcpServices") }}</span>
      </button>
      <button
        type="button"
        class="quick-action-item"
        :aria-label="t('agent.quickPluginMarket')"
        @click="emit('open-plugin-market')"
      >
        <span class="quick-action-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none">
            <path
              d="M8 1.9 13.3 4.6v6.8L8 14.1 2.7 11.4V4.6L8 1.9Z"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
            <path
              d="M2.9 4.7 8 7.4l5.1-2.7M8 7.4v6.5"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <span class="quick-action-label">{{ t("agent.quickPluginMarket") }}</span>
      </button>
    </nav>

    <div class="project-section">
      <div class="project-section-header">
        <div class="project-section-heading">
          <span class="project-section-title">{{ t("agent.projects") }}</span>
          <!-- 仅当本窗口有会话正在执行时才出现，与项目行上的绿点同一份账本。
               点击后在执行中的会话之间依次切换（列表从上到下），并滚动到目标行。 -->
          <button
            v-if="runningSessionCount > 0"
            type="button"
            class="project-running-hint"
            :aria-label="t('agent.runningSessionsHintTip')"
            @mouseenter="showButtonTooltip($event, t('agent.runningSessionsHintTip'))"
            @mouseleave="hideButtonTooltip"
            @blur="hideButtonTooltip"
            @click="handleRunningHintClick"
          >
            <span class="project-running-hint-dot" aria-hidden="true" />
            <span class="project-running-hint-text">{{
              t("agent.runningSessionsHint", { count: runningSessionCount })
            }}</span>
          </button>
        </div>
        <div class="project-section-actions">
          <button
            type="button"
            class="project-sort-btn project-add-group-btn"
            :aria-label="t('agent.addGroup')"
            :disabled="groupActionSaving"
            @mouseenter="showButtonTooltip($event, t('agent.addGroup'))"
            @mouseleave="hideButtonTooltip"
            @click="startCreateGroup"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
              <path
                d="M2.2 4.4A1.2 1.2 0 0 1 3.4 3.2h2.1l1 1.2h3.5a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2v-7.2Z"
                stroke="currentColor"
                stroke-width="1.25"
                stroke-linejoin="round"
              />
              <path
                d="M8 8.6v3M6.5 10.1h3"
                stroke="currentColor"
                stroke-width="1.25"
                stroke-linecap="round"
              />
            </svg>
          </button>
          <button
            type="button"
            class="project-sort-btn"
            :aria-label="t('agent.sortProjects')"
            :disabled="currentConversationBusy || !projects.length"
            @mouseenter="showButtonTooltip($event, t('agent.sortProjects'))"
            @mouseleave="hideButtonTooltip"
            @click="openProjectSortDialog"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
              <path
                d="M3 4.25h6M3 8h4.2M3 11.75h2.4M11.2 3v10M11.2 3 9.5 4.7M11.2 3l1.7 1.7"
                stroke="currentColor"
                stroke-width="1.25"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            class="project-add-btn"
            :class="{ disabled: !canAddProject }"
            :aria-label="t('agent.addProject')"
            :aria-disabled="!canAddProject"
            @mouseenter="showButtonTooltip($event, t('agent.addProject'))"
            @mouseleave="hideButtonTooltip"
            @click="emit('add-project')"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M7 3.5h2v9h-2v-9zm-3.5 3.5h9v2h-9v-2z"
              />
            </svg>
          </button>
        </div>
      </div>
      <div
        ref="projectTreeRef"
        class="project-tree"
        :class="{ 'has-groups': projectGroups.length > 0 }"
        @scroll.passive="handleProjectTreeScroll"
      >
        <template v-for="section in projectGroupSections" :key="section.key">
          <!-- 整行（含文字右侧的空白处）都可点击折叠/展开；
               行内的折叠箭头、重命名输入框、操作按钮各自 stop 自己处理，
               因此这里的点击只负责「遗漏的空白区域」。 -->
          <div
            v-if="section.showHeader"
            class="project-group-header"
            :class="{
              'is-ungrouped': !section.group,
              'is-active': section.hasActiveSession,
            }"
            @mousedown="handleGroupHeaderMousedown(section)"
            @click="handleGroupHeaderClick(section)"
          >
            <button
              type="button"
              class="project-group-chevron"
              :aria-expanded="!isGroupCollapsed(section.key)"
              @click.stop="toggleGroupCollapse(section.key)"
            >
              <svg
                viewBox="0 0 16 16"
                aria-hidden="true"
                :class="{ collapsed: isGroupCollapsed(section.key) }"
              >
                <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
              </svg>
            </button>
            <div class="name-part c-flex-x-start">
              <input
                v-if="section.group && renamingGroupId === section.group.id"
                :ref="setGroupRenameInputRef"
                v-model="renamingGroupName"
                class="project-group-rename-input ui-focus-ring"
                type="text"
                autofocus
                :placeholder="t('agent.groupName')"
                @click.stop
                @keydown.enter="handleGroupRenameEnter"
                @keydown.esc="handleGroupRenameEsc"
                @blur="commitRenameGroup"
                @compositionstart="groupRenameImeComposing = true"
                @compositionend="handleGroupRenameCompositionEnd"
              />
              <button
                v-else
                type="button"
                class="project-group-name"
                @click.stop="toggleGroupCollapse(section.key)"
                @dblclick.stop="
                  section.group && startRenameGroup(section.group, $event)
                "
              >
                {{ section.name }}
              </button>
              <!-- 分组 tag：区分「分组」与「项目」两种行，配色避开 worktree 徽标的绿色 -->
              <span v-if="section.group" class="project-group-tag">
                {{ t("agent.groupTag") }}
              </span>
              <!-- 项目数量移到分组名左侧，紧贴折叠箭头 -->
              <span class="project-group-count">{{
                section.projects.length
              }}</span>
            </div>
            <div v-if="section.group" class="project-group-actions" @click.stop>
              <button
                type="button"
                class="tree-action-btn"
                :aria-label="t('agent.addProjectToGroup')"
                :disabled="!canAddProject"
                @mouseenter="
                  showButtonTooltip($event, t('agent.addProjectToGroup'))
                "
                @mouseleave="hideButtonTooltip"
                @click="addProjectToGroup(section.group, $event)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M7 3.5h2v9h-2v-9zm-3.5 3.5h9v2h-9v-2z"
                  />
                </svg>
              </button>
              <button
                type="button"
                class="tree-action-btn"
                :aria-label="t('agent.renameGroup')"
                :disabled="groupActionSaving"
                @mouseenter="showButtonTooltip($event, t('agent.renameGroup'))"
                @mouseleave="hideButtonTooltip"
                @click="startRenameGroup(section.group, $event)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M11.1 1.5a1.4 1.4 0 0 1 2 2L5.2 11.4 2.5 12l.6-2.7L11.1 1.5zM2 13.5h12v1.5H2v-1.5z"
                  />
                </svg>
              </button>
              <button
                type="button"
                class="tree-action-btn danger"
                :class="{ 'is-blocked': section.projects.length > 0 }"
                :aria-label="
                  section.projects.length > 0
                    ? t('agent.deleteGroupBlockedHint')
                    : t('agent.deleteGroup')
                "
                :disabled="groupActionSaving"
                @mouseenter="
                  showButtonTooltip(
                    $event,
                    section.projects.length > 0
                      ? t('agent.deleteGroupBlockedHint')
                      : t('agent.deleteGroup'),
                  )
                "
                @mouseleave="hideButtonTooltip"
                @click="requestDeleteGroup(section.group, $event)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M4.1 3.5 3.5 4.1 7.4 8l-3.9 3.9.6.6L8 8.6l3.9 3.9.6-.6L8.6 8l3.9-3.9-.6-.6L8 7.4 4.1 3.5z"
                  />
                </svg>
              </button>
            </div>
          </div>
          <div
            v-for="p in section.projects"
            v-show="!section.showHeader || !isGroupCollapsed(section.key)"
            :key="p.id"
            class="project-group"
            :class="{
              expanded: !isProjectCollapsed(p.id),
              active: activeProjectId === p.id,
              'is-ungrouped': !section.group,
            }"
          >
            <div
              class="project-row"
              :class="{
                active: activeProjectId === p.id,
              }"
              @click="handleProjectRowClick(p.id, $event)"
            >
              <button
                type="button"
                class="project-chevron"
                :aria-expanded="!isProjectCollapsed(p.id)"
                :title="
                  isProjectCollapsed(p.id)
                    ? t('agent.expandProject')
                    : t('agent.collapseProject')
                "
                @click.stop="toggleProjectCollapse(p.id)"
              >
                <svg
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  :class="{ collapsed: isProjectCollapsed(p.id) }"
                >
                  <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
                </svg>
              </button>
              <div
                class="project-row-main"
                @mouseenter="showProjectHintTooltip($event, p)"
                @mouseleave="hideProjectHintTooltip"
              >
                <svg
                  class="project-folder-icon"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path
                    fill="currentColor"
                    d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.2 1.5H12.5A1.5 1.5 0 0 1 14 6v6.5A1.5 1.5 0 0 1 12.5 12h-9A1.5 1.5 0 0 1 2 10.5V4.5z"
                  />
                </svg>
                <span class="project-name">
                  {{ p.name }}
                </span>
                <span v-if="p.isWorktree" class="project-worktree-badge"
                  >worktree</span
                >
              </div>
              <!-- <span class="project-meta">{{
                projectParentLabel(p.rootPath)
              }}</span> -->
              <div class="project-row-actions" @click.stop>
                <button
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('agent.viewArchivedSessions')"
                  @mouseenter="
                    showButtonTooltip($event, t('agent.viewArchivedSessions'))
                  "
                  @mouseleave="hideButtonTooltip"
                  @mousedown.prevent
                  @click.stop="emit('open-archived-sessions', p.id, $event)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <path
                      d="M3 2.5h10l1 2.7v7.3A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5V5.2l1-2.7Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M2.4 5.2h11.2M6 8h4"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('agent.createWorktreeProjectTooltip')"
                  @mouseenter="
                    showButtonTooltip(
                      $event,
                      t('agent.createWorktreeProjectTooltip'),
                    )
                  "
                  @mouseleave="hideButtonTooltip"
                  @mousedown.prevent
                  @click.stop="emit('create-worktree-project', p.id)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <path
                      d="M8 2v8.2"
                      stroke="currentColor"
                      stroke-width="1.25"
                      stroke-linecap="round"
                    />
                    <circle
                      cx="8"
                      cy="2.7"
                      r="1.45"
                      stroke="currentColor"
                      stroke-width="1.15"
                    />
                    <circle
                      cx="4.3"
                      cy="12.2"
                      r="1.45"
                      stroke="currentColor"
                      stroke-width="1.15"
                    />
                    <circle
                      cx="11.7"
                      cy="12.2"
                      r="1.45"
                      stroke="currentColor"
                      stroke-width="1.15"
                    />
                    <path
                      d="M8 8.2 4.3 10.75M8 8.2l3.7 2.55"
                      stroke="currentColor"
                      stroke-width="1.25"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('agent.projectSettingsTooltip')"
                  :disabled="isProjectBusy(p.id)"
                  @mouseenter="
                    showButtonTooltip(
                      $event,
                      projectBusyTitle(p.id) ||
                        t('agent.projectSettingsTooltip'),
                    )
                  "
                  @mouseleave="hideButtonTooltip"
                  @mousedown.prevent
                  @click.stop="emit('open-project-settings', p.id)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <circle
                      cx="8"
                      cy="8"
                      r="2.1"
                      stroke="currentColor"
                      stroke-width="1.25"
                    />
                    <path
                      stroke="currentColor"
                      stroke-width="1.25"
                      stroke-linecap="round"
                      d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.52 3.52l1.06 1.06M11.42 11.42l1.06 1.06M3.52 12.48l1.06-1.06M11.42 4.58l1.06-1.06"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('common.edit')"
                  @mouseenter="showButtonTooltip($event, t('common.edit'))"
                  @mouseleave="hideButtonTooltip"
                  @mousedown.prevent
                  @click.stop="startRenameProject(p, $event)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M11.1 1.5a1.4 1.4 0 0 1 2 2L5.2 11.4 2.5 12l.6-2.7L11.1 1.5zM2 13.5h12v1.5H2v-1.5z"
                    />
                  </svg>
                </button>
                <button
                  v-if="projectGroups.length"
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('agent.moveToGroup')"
                  :disabled="groupActionSaving"
                  @mouseenter="
                    showButtonTooltip($event, t('agent.moveToGroup'))
                  "
                  @mouseleave="hideButtonTooltip"
                  @mousedown.prevent
                  @click.stop="openMoveProjectGroupDialog(p, $event)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                    <path
                      d="M2.5 4.5h4.1l1.1 1.4h5.8v5.6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M8.7 9h4.4m0 0-1.4-1.4M13.1 9l-1.4 1.4"
                      stroke="currentColor"
                      stroke-width="1.2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tree-action-btn"
                  :aria-label="t('agent.projectNewChatTooltip')"
                  @mouseenter="
                    showButtonTooltip($event, t('agent.projectNewChatTooltip'))
                  "
                  @mouseleave="hideButtonTooltip"
                  @click.stop="emit('new-chat', p.id)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M7 3.5h2v9h-2v-9zm-3.5 3.5h9v2h-9v-2z"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tree-action-btn danger"
                  :aria-label="t('agent.projectDeleteTooltip')"
                  :disabled="!canDeleteProject || isProjectBusy(p.id)"
                  @mouseenter="
                    showButtonTooltip(
                      $event,
                      projectBusyTitle(p.id) || t('agent.projectDeleteTooltip'),
                    )
                  "
                  @mouseleave="hideButtonTooltip"
                  @click.stop="emit('request-delete-project', p.id, $event)"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M4.1 3.5 3.5 4.1 7.4 8l-3.9 3.9.6.6L8 8.6l3.9 3.9.6-.6L8.6 8l3.9-3.9-.6-.6L8 7.4 4.1 3.5z"
                    />
                  </svg>
                </button>
              </div>
            </div>
            <div
              class="project-children-shell"
              :class="{ collapsed: isProjectCollapsed(p.id) }"
              :aria-hidden="isProjectCollapsed(p.id)"
            >
              <div class="project-children">
                <div
                  v-for="s in sessionsForProject(p.id)"
                  :key="s.id"
                  class="session-item"
                  :data-session-id="s.id"
                  :class="{
                    active: currentSessionId === s.id,
                    generating: isSessionGenerating(s.id),
                    renaming: renamingSessionId === s.id,
                  }"
                  @click="onSelectSession(s.id)"
                  @contextmenu="openSessionContextMenu(s, $event)"
                >
                  <div class="session-body">
                    <span
                      v-if="
                        isSessionGenerating(s.id) && renamingSessionId !== s.id
                      "
                      class="session-generating-dot"
                      @mouseenter="
                        showButtonTooltip($event, t('agent.sessionGenerating'))
                      "
                      @mouseleave="hideButtonTooltip"
                      @focus="
                        showButtonTooltip($event, t('agent.sessionGenerating'))
                      "
                      @blur="hideButtonTooltip"
                    />
                    <input
                      v-if="renamingSessionId === s.id"
                      :ref="setRenameInputRef"
                      v-model="renamingTitle"
                      class="session-rename-input ui-focus-ring"
                      autofocus
                      type="text"
                      @click.stop
                      @dblclick.stop
                      @keydown.enter="handleInlineRenameEnter"
                      @keydown.esc="handleInlineRenameEsc"
                      @blur="commitInlineRenameSession"
                      @compositionstart="imeComposing = true"
                      @compositionend="handleInlineRenameCompositionEnd"
                    />
                    <span
                      v-else
                      class="session-title"
                      @dblclick.stop="startInlineRenameSession(s, $event)"
                    >
                      {{ translateSessionTitle(i18n, s.title) }}
                    </span>
                    <span
                      v-if="renamingSessionId !== s.id"
                      class="session-time"
                      >{{ formatRelativeTime(s.updatedAt) }}</span
                    >
                  </div>
                  <div class="session-actions">
                    <button
                      type="button"
                      class="tree-action-btn"
                      :aria-label="t('agent.archiveSession')"
                      :disabled="isSessionGenerating(s.id)"
                      @mouseenter="
                        showButtonTooltip(
                          $event,
                          sessionBusyTitle(s.id) || t('agent.archiveSession'),
                        )
                      "
                      @mouseleave="hideButtonTooltip"
                      @click="emit('archive-session', s.id, $event)"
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
                    </button>
                    <button
                      type="button"
                      class="tree-action-btn"
                      :aria-label="t('common.edit')"
                      @mouseenter="showButtonTooltip($event, t('common.edit'))"
                      @mouseleave="hideButtonTooltip"
                      @mousedown.prevent
                      @click="startRenameSession(s, $event)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M11.1 1.5a1.4 1.4 0 0 1 2 2L5.2 11.4 2.5 12l.6-2.7L11.1 1.5zM2 13.5h12v1.5H2v-1.5z"
                        />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="tree-action-btn"
                      aria-label="移动到其他项目"
                      :disabled="
                        isSessionGenerating(s.id) || projects.length < 2
                      "
                      @mouseenter="
                        showButtonTooltip(
                          $event,
                          sessionBusyTitle(s.id) || '移动到其他项目',
                        )
                      "
                      @mouseleave="hideButtonTooltip"
                      @mousedown.prevent
                      @click="openMoveSessionDialog(s, $event)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
                        <path
                          d="M2.5 4.5h4.1l1.1 1.4h5.8v5.6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"
                          stroke="currentColor"
                          stroke-width="1.2"
                          stroke-linejoin="round"
                        />
                        <path
                          d="M8.7 9h4.4m0 0-1.4-1.4M13.1 9l-1.4 1.4"
                          stroke="currentColor"
                          stroke-width="1.2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="tree-action-btn danger"
                      :aria-label="t('agent.deleteSession')"
                      :disabled="isSessionGenerating(s.id)"
                      @mouseenter="
                        showButtonTooltip(
                          $event,
                          sessionBusyTitle(s.id) || t('agent.deleteSession'),
                        )
                      "
                      @mouseleave="hideButtonTooltip"
                      @click="emit('request-delete-session', s.id, $event)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          fill="currentColor"
                          d="M4.1 3.5 3.5 4.1 7.4 8l-3.9 3.9.6.6L8 8.6l3.9 3.9.6-.6L8.6 8l3.9-3.9-.6-.6L8 7.4 4.1 3.5z"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
                <div
                  v-if="showSessionSkeletonForProject(p.id)"
                  class="session-loading-indicator"
                  role="status"
                  aria-live="polite"
                >
                  <span
                    class="session-loading-spinner"
                    aria-hidden="true"
                  ></span>
                  <span class="session-loading-text">{{
                    t("common.loading")
                  }}</span>
                </div>
                <p
                  v-else-if="!sessionsForProject(p.id).length"
                  class="no-sessions-inline"
                >
                  {{ t("agent.noSessionsInProject") }}
                </p>
              </div>
            </div>
          </div>
          <p
            v-if="
              section.showHeader &&
              !section.projects.length &&
              !isGroupCollapsed(section.key)
            "
            class="project-group-empty"
          >
            {{ t("agent.noProjectsInGroup") }}
          </p>

          <div v-if="!section.group && projectGroupSections?.length > 1" class="separate">-</div>
        </template>
        <p
          v-if="groupError && !creatingGroup && !pendingDeleteGroup && !blockedDeleteGroup"
          class="project-group-error"
        >
          {{ groupError }}
        </p>
        <p v-if="!projects.length" class="no-sessions">
          {{ t("agent.noSessions") }}
        </p>
      </div>
      <!--
        项目树「回到顶部 / 回到底部」：
        与右侧会话区那一列圆形浮动按钮同款，但这里只服务左栏项目树自身这个滚动容器，
        浮在树内容右下角（设置按钮正上方）。

        出现时机严格按「可滚余量」判断，而不是按固定阈值：
        · 顶部：scrollTop > 0 → 还有内容在视口上方，给「回到顶部」；
        · 底部：scrollHeight - scrollTop - clientHeight > 0 → 还没到底，给「回到底部」。
        两者互相独立，因此列表很短时都不会出现，滚到中间时两个同时出现。
        点击一律 smooth 滚动，与右侧会话区按钮的行为保持一致。
      -->
      <div
        v-show="treeCanScrollTop || treeCanScrollBottom"
        class="tree-scroll-buttons"
      >
        <button
          v-show="treeCanScrollTop"
          type="button"
          class="tree-scroll-btn"
          :aria-label="t('agent.treeScrollToTop')"
          @click="scrollProjectTreeToTop()"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M8 4.5 3.8 8.7l.7.7L8 5.9l3.5 3.5.7-.7L8 4.5Z"
            />
          </svg>
        </button>
        <button
          v-show="treeCanScrollBottom"
          type="button"
          class="tree-scroll-btn"
          :aria-label="t('agent.treeScrollToBottom')"
          @click="scrollProjectTreeToBottom()"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M8 11.5 3.8 7.3l.7-.7L8 10.1l3.5-3.5.7.7L8 11.5Z"
            />
          </svg>
        </button>
      </div>
    </div>
    <button type="button" class="settings-btn" @click="emit('open-settings')">
      <span class="settings-btn-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" aria-hidden="true" fill="none">
          <circle
            cx="8"
            cy="8"
            r="2.1"
            stroke="currentColor"
            stroke-width="1.25"
          />
          <path
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
            d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.52 3.52l1.06 1.06M11.42 11.42l1.06 1.06M3.52 12.48l1.06-1.06M11.42 4.58l1.06-1.06"
          />
        </svg>
      </span>
      <span class="settings-btn-label">{{ t("agent.settings") }}</span>
    </button>
  </aside>

  <Teleport to="body">
    <!-- 「创建分组」弹窗：替代原先在项目树底部预增生行内 input 的交互。
         输入名称 → 回车 / 点「创建分组」提交；Esc、点遮罩、点取消关闭。 -->
    <Transition name="edit-dialog-motion">
      <div
        v-if="creatingGroup"
        class="edit-dialog-backdrop"
        @mousedown.self="cancelCreateGroup"
        @keydown.esc="handleGroupCreateEsc"
      >
        <section
          class="edit-dialog create-group-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.createGroup')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.createGroup") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <label class="edit-field">
              <span>{{ t("agent.groupName") }}</span>
              <input
                :ref="setGroupCreateInputRef"
                v-model="creatingGroupName"
                class="edit-input ui-focus-ring"
                type="text"
                autofocus
                :placeholder="t('agent.groupNamePlaceholder')"
                :disabled="groupActionSaving"
                @keydown.enter="handleGroupCreateEnter"
                @compositionstart="groupCreateImeComposing = true"
                @compositionend="handleGroupCreateCompositionEnd"
              />
            </label>
            <p v-if="groupError" class="edit-error">{{ groupError }}</p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="groupActionSaving"
              @click="cancelCreateGroup"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="groupActionSaving"
              @click="commitCreateGroup"
            >
              {{
                groupActionSaving ? t("common.loading") : t("agent.createGroup")
              }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="blockedDeleteGroup"
        class="edit-dialog-backdrop"
        @mousedown.self="closeBlockedDeleteGroup"
      >
        <section
          class="edit-dialog"
          role="alertdialog"
          aria-modal="true"
          :aria-label="t('agent.deleteGroupBlockedTitle')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.deleteGroupBlockedTitle") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="move-session-desc">
              {{
                t("agent.deleteGroupBlockedMessage", {
                  name: blockedDeleteGroup.name,
                  count: blockedDeleteGroup.count,
                })
              }}
            </p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn primary"
              @click="closeBlockedDeleteGroup"
            >
              {{ t("agent.confirm") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="pendingDeleteGroup"
        class="edit-dialog-backdrop"
        @mousedown.self="cancelDeleteGroup"
      >
        <section
          class="edit-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.deleteGroupConfirmTitle')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.deleteGroupConfirmTitle") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="move-session-desc">
              {{
                t("agent.deleteGroupConfirmMessage", {
                  name: pendingDeleteGroup.name,
                })
              }}
            </p>
            <p v-if="groupError" class="edit-error">{{ groupError }}</p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="groupActionSaving"
              @click="cancelDeleteGroup"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="groupActionSaving"
              @click="confirmDeleteGroup"
            >
              {{ groupActionSaving ? t("common.loading") : t("agent.confirm") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="movingProject"
        class="edit-dialog-backdrop"
        @mousedown.self="closeMoveProjectGroupDialog"
      >
        <section
          class="edit-dialog move-session-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.moveToGroupTitle')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.moveToGroupTitle") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="move-session-desc">
              {{ t("agent.moveToGroupDesc", { name: movingProject.name }) }}
            </p>
            <div class="edit-field">
              <span>{{ t("agent.moveToGroupTitle") }}</span>
              <div
                class="move-project-options"
                role="radiogroup"
                :aria-label="t('agent.moveToGroupTitle')"
              >
                <button
                  type="button"
                  class="move-project-option"
                  :class="{ selected: movingProjectTargetGroupId === '' }"
                  role="radio"
                  :aria-checked="movingProjectTargetGroupId === ''"
                  @click="movingProjectTargetGroupId = ''"
                >
                  <span class="move-project-option-icon" aria-hidden="true">
                    <svg viewBox="0 0 16 16" fill="none">
                      <path
                        d="M3 4.6h10M3 8h10M3 11.4h6"
                        stroke="currentColor"
                        stroke-width="1.3"
                        stroke-linecap="round"
                      />
                    </svg>
                  </span>
                  <span class="move-project-option-main">
                    <span class="move-project-option-name">{{
                      t("agent.moveToUngrouped")
                    }}</span>
                  </span>
                  <span class="move-project-option-check" aria-hidden="true">
                    <svg viewBox="0 0 16 16">
                      <path
                        d="M3.5 8.2 6.6 11.2 12.6 4.8"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </span>
                </button>
                <button
                  v-for="group in projectGroups"
                  :key="group.id"
                  type="button"
                  class="move-project-option"
                  :class="{ selected: movingProjectTargetGroupId === group.id }"
                  role="radio"
                  :aria-checked="movingProjectTargetGroupId === group.id"
                  @click="movingProjectTargetGroupId = group.id"
                >
                  <span class="move-project-option-icon" aria-hidden="true">
                    <svg viewBox="0 0 16 16">
                      <path
                        fill="currentColor"
                        d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.2 1.5H12.5A1.5 1.5 0 0 1 14 6v6.5A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5v-8Z"
                      />
                    </svg>
                  </span>
                  <span class="move-project-option-main">
                    <span class="move-project-option-name">{{
                      group.name
                    }}</span>
                  </span>
                  <span class="move-project-option-check" aria-hidden="true">
                    <svg viewBox="0 0 16 16">
                      <path
                        d="M3.5 8.2 6.6 11.2 12.6 4.8"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </span>
                </button>
              </div>
            </div>
            <p v-if="!projectGroups.length" class="edit-error">
              {{ t("agent.noGroupsAvailable") }}
            </p>
            <p v-if="movingProjectError" class="edit-error">
              {{ movingProjectError }}
            </p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="movingProjectSaving"
              @click="closeMoveProjectGroupDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="movingProjectSaving"
              @click="confirmMoveProjectGroup"
            >
              {{
                movingProjectSaving ? t("common.loading") : t("agent.confirm")
              }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="movingSession"
        class="edit-dialog-backdrop"
        @mousedown.self="closeMoveSessionDialog"
      >
        <section
          class="edit-dialog move-session-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="移动到其他项目"
        >
          <header class="edit-dialog-header">
            <h2>移动到其他项目</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="move-session-desc">
              将会话「{{
                translateSessionTitle(i18n, movingSession.title)
              }}」移动到目标项目。
            </p>
            <div class="edit-field">
              <span>目标项目</span>
              <div
                class="move-project-options"
                role="radiogroup"
                aria-label="目标项目"
              >
                <button
                  v-for="project in movableTargetProjects"
                  :key="project.id"
                  type="button"
                  class="move-project-option"
                  :class="{ selected: movingTargetProjectId === project.id }"
                  role="radio"
                  :aria-checked="movingTargetProjectId === project.id"
                  @click="movingTargetProjectId = project.id"
                >
                  <span class="move-project-option-icon" aria-hidden="true">
                    <svg viewBox="0 0 16 16">
                      <path
                        fill="currentColor"
                        d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.2 1.5H12.5A1.5 1.5 0 0 1 14 6v6.5A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5v-8Z"
                      />
                    </svg>
                  </span>
                  <span class="move-project-option-main">
                    <span class="move-project-option-name">{{
                      project.name
                    }}</span>
                    <span class="move-project-option-path">{{
                      projectParentLabel(project.rootPath)
                    }}</span>
                  </span>
                  <span class="move-project-option-check" aria-hidden="true">
                    <svg viewBox="0 0 16 16">
                      <path
                        d="M3.5 8.2 6.6 11.2 12.6 4.8"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </span>
                </button>
              </div>
            </div>
            <p v-if="!movableTargetProjects.length" class="edit-error">
              暂无可移动的其他项目
            </p>
            <p v-if="moveSessionError" class="edit-error">
              {{ moveSessionError }}
            </p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="movingSessionSaving"
              @click="closeMoveSessionDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="movingSessionSaving || !movingTargetProjectId"
              @click="confirmMoveSession"
            >
              {{ movingSessionSaving ? "移动中..." : t("agent.confirm") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="editingTarget"
        class="edit-dialog-backdrop"
        @mousedown.self="closeEditDialog"
        @keydown="handleEditDialogKeydown"
      >
        <section
          class="edit-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="editingTitle"
        >
          <header class="edit-dialog-header">
            <h2>{{ editingTitle }}</h2>
          </header>
          <div class="edit-dialog-body">
            <label class="edit-field">
              <span>{{ editingNameLabel }}</span>
              <input
                v-model="editName"
                class="edit-input ui-focus-ring"
                type="text"
                :placeholder="editingNameLabel"
                autofocus
                @keydown.enter="handleEditNameEnter"
              />
            </label>
            <label v-if="editingTarget.type === 'project'" class="edit-field">
              <span>{{ t("agent.projectRootPath") }}</span>
              <div class="edit-path-row">
                <input
                  v-model="editRootPath"
                  class="edit-input ui-focus-ring"
                  type="text"
                  :placeholder="t('agent.projectRootHint')"
                  :disabled="currentConversationBusy"
                  :title="disabledWhileBusyTitle || t('agent.projectRootPath')"
                  @keydown.enter="handleEditNameEnter"
                />
                <button
                  type="button"
                  class="edit-path-browse-btn"
                  :disabled="currentConversationBusy"
                  :title="disabledWhileBusyTitle || t('agent.browseFolder')"
                  @click="pickEditProjectRootPath"
                >
                  {{ t("agent.browseFolder") }}
                </button>
              </div>
            </label>
            <div v-if="editingTarget.type === 'project'" class="edit-field">
              <span>{{ t("agent.gitAddress") }}</span>
              <div class="edit-path-row">
                <input
                  :value="
                    editGitRemoteLoading
                      ? t('agent.gitAddressLoading')
                      : editGitRemoteUrl || t('agent.gitAddressEmpty')
                  "
                  class="edit-input ui-focus-ring"
                  type="text"
                  readonly
                  tabindex="-1"
                  :title="
                    editGitRemoteUrl
                      ? `${editGitRemoteUrl}${
                          editProjectPathMissing
                            ? `\n${t('agent.gitAddressMissingPathHint')}`
                            : `\n${t('agent.gitAddressHint')}`
                        }`
                      : t('agent.gitAddressEmpty')
                  "
                />
                <button
                  v-if="editProjectPathMissing"
                  type="button"
                  class="edit-path-browse-btn edit-git-pull-btn"
                  :disabled="editGitPullBusy || !editGitRemoteUrl"
                  :title="
                    editGitRemoteUrl
                      ? t('agent.gitAddressPull')
                      : t('agent.gitAddressEmpty')
                  "
                  @click="pullProjectGitRepository"
                >
                  {{ editGitPullButtonText }}
                </button>
                <!--
                  非 Git 项目（目录里没有 .git）时，在 git 地址右侧给出「配置git」入口：
                  点开输入远程地址，主进程就地 git init + 配好 origin，项目随即升级为 Git 仓库。
                  仓库判定复用 checkGitTreeProject，因此入口与 git 树面板的可进入条件完全一致。
                -->
                <button
                  v-if="canInitProjectGit"
                  type="button"
                  class="edit-path-browse-btn edit-git-init-btn"
                  :disabled="gitInitBusy"
                  :title="t('agent.gitInitHint')"
                  @click="openGitInitDialog"
                >
                  {{ t("agent.gitInitAction") }}
                </button>
                <!--
                  Git 项目（目录里自带 .git）时，同一位置给出「删除git配置」入口：
                  二次确认后移除整个 .git 目录，工作区文件与项目记录都保留，
                  项目退回普通文件夹，之后还能重新配置。
                  判定用 hasLocalGit（只认本目录自己的 .git）：父级目录是仓库时不出现此入口。
                -->
                <button
                  v-if="canRemoveProjectGit"
                  type="button"
                  class="edit-path-browse-btn edit-git-remove-btn"
                  :disabled="gitRemoveBusy"
                  :title="t('agent.gitRemoveActionHint')"
                  @click="openGitRemoveDialog"
                >
                  {{ t("agent.gitRemoveAction") }}
                </button>
              </div>
            </div>
            <label class="edit-field">
              <span class="edit-field-title-row">
                <span>{{ t("agent.detailDescription") }}</span>
                <a
                  class="edit-field-markdown-ref"
                  href="https://markdown.com.cn/basic-syntax/"
                  target="_blank"
                  rel="noopener noreferrer"
                  @click.stop
                  >markdown语法参考</a
                >
              </span>
              <textarea
                ref="editDescriptionTextareaRef"
                v-model="editDescription"
                class="edit-textarea ui-focus-ring"
                :placeholder="t('agent.detailDescriptionPlaceholder')"
                rows="5"
                @paste="handleEditDescriptionPaste"
                @drop="handleEditDescriptionDrop"
                @dragover.prevent
              />
            </label>
            <div v-if="editDescription.trim()" class="edit-description-preview">
              <span class="edit-description-preview-title">Markdown 预览</span>
              <div
                class="edit-description-preview-body"
                v-html="editDescriptionPreviewHtml"
                @click="handleEditDescriptionPreviewClick"
              />
            </div>
            <p v-if="editError" class="edit-error">{{ editError }}</p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              @click="closeEditDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              @click="confirmEditDialog"
            >
              {{ t("agent.confirm") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <!--
      「配置git」弹窗：从编辑项目弹窗的 git 地址右侧按钮进入。
      只做一件事：输入远程地址 → 在项目路径下 git init 并配置 origin。
      因此它不是「克隆」：不下载内容、不改动已有文件，成功后项目直接升级为 Git 仓库。
    -->
    <Transition name="edit-dialog-motion">
      <div
        v-if="gitInitDialogOpen"
        class="edit-dialog-backdrop git-init-backdrop"
        @mousedown.self="closeGitInitDialog"
        @keydown.esc="closeGitInitDialog"
      >
        <section
          class="edit-dialog git-init-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.gitInitTitle')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.gitInitTitle") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="git-init-hint">{{ t("agent.gitInitHint") }}</p>
            <label class="edit-field">
              <span>{{ t("agent.gitInitAddressLabel") }}</span>
              <input
                v-model="gitInitAddress"
                class="edit-input ui-focus-ring"
                type="text"
                autofocus
                :placeholder="t('agent.gitInitAddressPlaceholder')"
                :disabled="gitInitBusy"
                @keydown.enter="handleGitInitAddressEnter"
              />
            </label>
            <p v-if="gitInitError" class="edit-error">{{ gitInitError }}</p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="gitInitBusy"
              @click="closeGitInitDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="gitInitBusy || !gitInitAddress.trim()"
              @click="submitGitInitDialog"
            >
              {{
                gitInitBusy ? t("agent.gitInitSubmitting") : t("agent.confirm")
              }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <!--
      「删除git配置」二次确认弹窗：从编辑项目弹窗的 git 地址右侧按钮进入。
      只做一件事：移除项目目录里的 .git。工作区文件、项目记录、会话都不受影响，
      因此这里把「会丢什么、不会丢什么」写清楚，避免用户误以为是删除项目。
    -->
    <Transition name="edit-dialog-motion">
      <div
        v-if="gitRemoveDialogOpen"
        class="edit-dialog-backdrop git-remove-backdrop"
        @mousedown.self="closeGitRemoveDialog"
        @keydown.esc="closeGitRemoveDialog"
      >
        <section
          class="edit-dialog git-remove-dialog"
          role="alertdialog"
          aria-modal="true"
          :aria-label="t('agent.gitRemoveConfirmTitle')"
        >
          <header class="edit-dialog-header">
            <h2>{{ t("agent.gitRemoveConfirmTitle") }}</h2>
          </header>
          <div class="edit-dialog-body">
            <p class="git-remove-hint">{{ t("agent.gitRemoveConfirmMessage") }}</p>
            <p class="git-remove-warning">{{ t("agent.gitRemoveWarning") }}</p>
            <p v-if="editGitRemoteUrl" class="git-remove-address">
              {{ editGitRemoteUrl }}
            </p>
            <p v-if="gitRemoveError" class="edit-error">{{ gitRemoveError }}</p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="gitRemoveBusy"
              @click="closeGitRemoveDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn danger"
              :disabled="gitRemoveBusy"
              @click="confirmGitRemoveDialog"
            >
              {{
                gitRemoveBusy
                  ? t("agent.gitRemoveBusy")
                  : t("agent.gitRemoveAction")
              }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="edit-dialog-motion">
      <div
        v-if="projectSortOpen"
        class="edit-dialog-backdrop project-sort-backdrop"
        @mousedown.self="closeProjectSortDialog"
        @keydown.esc="closeProjectSortDialog"
      >
        <section
          class="edit-dialog project-sort-dialog"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.sortProjects')"
        >
          <header class="edit-dialog-header project-sort-header">
            <div>
              <p>{{ t("agent.sortProjects") }}</p>
              <h2>{{ t("agent.sortProjectsTitle") }}</h2>
            </div>
            <button
              type="button"
              class="project-sort-close"
              :aria-label="t('common.close')"
              :disabled="projectSortSaving"
              @click="closeProjectSortDialog"
            >
              ×
            </button>
          </header>
          <div class="edit-dialog-body project-sort-body">
            <p class="project-sort-hint">{{ t("agent.sortProjectsHint") }}</p>
            <div
              v-if="projectSortDraft.length"
              class="project-sort-list"
              role="list"
            >
              <div
                v-for="section in projectSortSections"
                :key="section.key"
                class="project-sort-section"
                role="group"
                :aria-label="
                  section.group ? section.name : t('agent.ungroupedProjects')
                "
                @dragover="
                  section.group
                    ? handleSortGroupDragOver(section.group.id, $event)
                    : undefined
                "
                @dragend="section.group ? handleSortGroupDragEnd() : undefined"
              >
                <div
                  v-if="section.showTitle"
                  class="project-sort-section-header"
                  :class="{
                    'is-ungrouped': !section.group,
                    'is-group-dragging':
                      !!section.group &&
                      draggingSortGroupId === section.group.id,
                  }"
                  :draggable="section.group ? 'true' : undefined"
                  @dragstart="
                    section.group
                      ? handleSortGroupDragStart(section.group.id, $event)
                      : undefined
                  "
                >
                  <span
                    v-if="section.group"
                    class="project-sort-grip"
                    aria-hidden="true"
                  >
                    <svg viewBox="0 0 16 16" fill="none">
                      <path
                        d="M5 4h.01M5 8h.01M5 12h.01M10 4h.01M10 8h.01M10 12h.01"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                      />
                    </svg>
                  </span>
                  <span class="project-sort-section-title">
                    {{
                      section.group
                        ? section.name
                        : t("agent.ungroupedProjects")
                    }}
                  </span>
                  <span v-if="section.group" class="project-group-tag">
                    {{ t("agent.groupTag") }}
                  </span>
                  <span class="project-sort-section-count">{{
                    section.projects.length
                  }}</span>
                  <div v-if="section.group" class="project-sort-actions">
                    <button
                      type="button"
                      class="project-sort-move"
                      :aria-label="t('agent.sortGroupMoveUp')"
                      :title="t('agent.sortGroupMoveUp')"
                      :disabled="
                        projectSortSaving ||
                        projectSortGroupIndex(section.group.id) <= 0
                      "
                      @click="
                        moveGroupInSortDraft(
                          projectSortGroupIndex(section.group.id),
                          -1,
                        )
                      "
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="m4 10 4-4 4 4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="project-sort-move"
                      :aria-label="t('agent.sortGroupMoveDown')"
                      :title="t('agent.sortGroupMoveDown')"
                      :disabled="
                        projectSortSaving ||
                        projectSortGroupIndex(section.group.id) >=
                          projectSortGroupDraft.length - 1
                      "
                      @click="
                        moveGroupInSortDraft(
                          projectSortGroupIndex(section.group.id),
                          1,
                        )
                      "
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="m4 6 4 4 4-4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
                <div
                  v-for="(project, index) in section.projects"
                  :key="project.id"
                  class="project-sort-item"
                  :class="{
                    dragging: draggingProjectId === project.id,
                    'is-grouped': !!section.group,
                  }"
                  role="listitem"
                  draggable="true"
                  @dragstart="handleProjectSortDragStart(project.id, $event)"
                  @dragover="handleProjectSortDragOver(project.id, $event)"
                  @dragend="handleProjectSortDragEnd"
                >
                  <span class="project-sort-grip" aria-hidden="true">
                    <svg viewBox="0 0 16 16" fill="none">
                      <path
                        d="M5 4h.01M5 8h.01M5 12h.01M10 4h.01M10 8h.01M10 12h.01"
                        stroke="currentColor"
                        stroke-width="2.2"
                        stroke-linecap="round"
                      />
                    </svg>
                  </span>
                  <span class="project-sort-index">{{ index + 1 }}</span>
                  <span class="project-sort-main">
                    <strong>{{ project.name }}</strong>
                    <small>{{ projectParentLabel(project.rootPath) }}</small>
                  </span>
                  <div class="project-sort-actions">
                    <button
                      type="button"
                      class="project-sort-move"
                      :aria-label="t('agent.sortProjectsMoveUp')"
                      :title="t('agent.sortProjectsMoveUp')"
                      :disabled="projectSortSaving || index === 0"
                      @click="moveProjectInSortDraft(section.key, index, -1)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="m4 10 4-4 4 4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="project-sort-move"
                      :aria-label="t('agent.sortProjectsMoveDown')"
                      :title="t('agent.sortProjectsMoveDown')"
                      :disabled="
                        projectSortSaving ||
                        index === section.projects.length - 1
                      "
                      @click="moveProjectInSortDraft(section.key, index, 1)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path
                          d="m4 6 4 4 4-4"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
                <p
                  v-if="section.group && !section.projects.length"
                  class="project-sort-section-empty"
                >
                  {{ t("agent.noProjectsInGroup") }}
                </p>
              </div>
            </div>
            <p v-else class="project-sort-empty">{{ t("agent.noSessions") }}</p>
            <p v-if="projectSortError" class="edit-error">
              {{ projectSortError }}
            </p>
          </div>
          <footer class="edit-dialog-footer">
            <button
              type="button"
              class="edit-dialog-btn"
              :disabled="projectSortSaving"
              @click="closeProjectSortDialog"
            >
              {{ t("common.cancel") }}
            </button>
            <button
              type="button"
              class="edit-dialog-btn primary"
              :disabled="projectSortSaving || !projectSortDraft.length"
              @click="saveProjectSort"
            >
              {{ projectSortSaving ? t("common.loading") : t("common.save") }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <div
      v-if="sessionContextMenu.visible && sessionContextMenu.session"
      class="session-context-menu"
      :style="{
        left: `${sessionContextMenu.x}px`,
        top: `${sessionContextMenu.y}px`,
      }"
      @click.stop
      @contextmenu.prevent.stop
    >
      <button
        type="button"
        :disabled="
          isSessionGenerating(sessionContextMenu.session.id) ||
          projects.length < 2
        "
        @click="openMoveSessionDialog(sessionContextMenu.session, $event)"
      >
        移动到其他项目
      </button>
    </div>

    <div
      v-if="projectHintTooltip"
      class="project-row-tooltip interactive"
      :style="{
        top: `${projectHintTooltip.y}px`,
        left: `${projectHintTooltip.x}px`,
        transform: 'translateY(-50%)',
      }"
      role="tooltip"
      @mouseenter="keepProjectHintTooltip"
      @mouseleave="hideProjectHintTooltip"
    >
      <!-- 项目介绍（Markdown 渲染，支持图片预览与外链跳转） -->
      <div
        v-if="projectHintTooltip.description"
        class="project-row-tooltip-description"
        v-html="projectHintDescriptionHtml"
        @click="handleEditDescriptionPreviewClick"
      />
      <!-- 技能提示与项目介绍纵向排布在同一个浮层内，二者不会互相遮挡 -->
      <p v-if="projectHintTooltip.skillHint" class="project-row-tooltip-text">
        {{ projectHintTooltip.skillHint }}
      </p>
      <button
        v-if="projectHintTooltip.skillHint"
        type="button"
        class="project-row-tooltip-dismiss"
        @click.stop="dismissProjectSkillsHint"
      >
        {{ t("agent.projectSkillsHintDismiss") }}
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.sidebar {
  display: flex;
  flex-direction: column;
  width: 272px;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-base);
  /* 侧栏内容贴边排布，仅保留呼吸用的极小内边距 */
  padding: 0.6rem 0.5rem;
  gap: 0.5rem;
  -webkit-user-select: none;
  user-select: none;
}

/* 侧边栏树形控件不用全局 button 的新拟态阴影 */
.sidebar button:not(.settings-btn) {
  box-shadow: none;
  border: none;
  padding: 0 5px;
  font-size: inherit;
  letter-spacing: inherit;
  font-weight: 700;
  background: transparent;
}

.sidebar button:not(.settings-btn):hover:not(:disabled),
.sidebar button:not(.settings-btn):active:not(:disabled) {
  box-shadow: none;
  transform: none;
}

.project-section {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  flex: 1;
  min-height: 0;
  /* 「回到顶部 / 回到底部」的定位上下文：相对项目树（而不是整个侧栏）贴右下角。 */
  position: relative;
}

/* ---------------------------------------------------------------------------
   项目树浮动滚动按钮（回到顶部 / 回到底部）
   与右侧会话区 `.chat-scroll-btn` 保持同一套尺寸（1.6rem 圆形）、描边与阴影，
   只是在更窄的侧栏里收小一档，避免压住会话标题。
   位置贴着项目树右下角：`bottom: 0.35rem` 让位给最后一行会话，
   `right: 0.15rem` 与树内容的滚动条留一点缝。
   --------------------------------------------------------------------------- */
.tree-scroll-buttons {
  position: absolute;
  left: 0;
  bottom: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  pointer-events: none;
}

.sidebar button.tree-scroll-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1.5rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.96);
  color: var(--text-muted);
  box-shadow: var(--shadow-raised-sm);
  cursor: pointer;
  pointer-events: auto;
  transition:
    color 0.16s ease,
    border-color 0.16s ease,
    background 0.16s ease,
    transform 0.16s var(--ease-out);
  opacity: 0.8;
}

.sidebar button.tree-scroll-btn:hover:not(:disabled) {
  opacity: 1;
  box-shadow: var(--shadow-raised-sm);
  color: var(--primary-hover);
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--surface);
  transform: translateY(-1px);
}

.sidebar button.tree-scroll-btn:active:not(:disabled) {
  transform: translateY(0);
}

.sidebar button.tree-scroll-btn:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.55);
  outline-offset: 2px;
}

.tree-scroll-btn svg {
  width: 0.85rem;
  height: 0.85rem;
}

/* ---------------------------------------------------------------------------
   顶部快捷项：新建会话 / 定时任务 / 重要数据 / SKILL / MCP / 插件市场
   视觉上比项目树更「轻」：无边框、纯文字行，hover 才出现暖色底，
   避免与下方「项目 → 会话」两级列表抢注意力。
   --------------------------------------------------------------------------- */
.quick-actions {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-bottom: 0.4rem;
  margin-bottom: 0.15rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

/* 注意：`.sidebar button:not(.settings-btn)` 的特异性是 (0,2,1)，
   这里必须带上 `.sidebar` 与 `button` 前缀（并靠后声明）才能覆盖它的
   内边距、字重与 background: transparent。 */
.sidebar button.quick-action-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  min-height: 1.85rem;
  padding: 0.3rem 0.45rem 0.3rem 0.8rem;
  border: none;
  border-radius: 7px;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: var(--text-md);
  font-weight: 650;
  letter-spacing: normal;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.12s ease,
    color 0.12s ease;
}

.sidebar button.quick-action-item:hover:not(:disabled),
.sidebar button.quick-action-item:active:not(:disabled) {
  box-shadow: none;
  transform: none;
}

.sidebar button.quick-action-item:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--text);
}

.sidebar button.quick-action-item:active:not(:disabled) {
  background: rgba(184, 149, 106, 0.18);
}

.sidebar button.quick-action-item.disabled,
.sidebar button.quick-action-item:disabled {
  opacity: 0.42;
  cursor: not-allowed;
  background: transparent;
  color: var(--text-secondary);
}

.quick-action-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
  color: var(--primary);
}

.quick-action-icon svg {
  width: 100%;
  height: 100%;
}

.quick-action-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.2;
}

.project-tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-right: 0.1rem;
}
/* 「未分组」区段与自定义分组之间的分隔线。
   原先的纯黑实线过重，与侧栏整体低对比、暖棕调的文字/描边体系冲突；
   改为品牌暖棕的低透明度渐变，两端淡出，只作区段暗示而不抢视觉焦点。 */
.project-tree .separate {
  width: 95%;
  height: 2px;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    rgba(184, 149, 106, 0) 0%,
    rgba(184, 149, 106, 0.2) 20%,
    rgba(184, 149, 106, 0.34) 50%,
    rgba(184, 149, 106, 0.2) 80%,
    rgba(184, 149, 106, 0) 100%
  );
  margin: 8px auto;
  color: #ffffff00;
}

.project-group {
  display: flex;
  flex-direction: column;
}

/* ---------------------------------------------------------------------------
   项目分组标题行与分组容器
   --------------------------------------------------------------------------- */
.project-group-section {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.project-group-section + .project-group-section {
  margin-top: 0.35rem;
}

.project-group-header {
  position: relative;
  display: flex;
  align-items: center;
  min-height: 1.75rem;
  /* 左内边距与项目行的「2px 左边框 + 0.35rem 内边距」等价，
     使分组折叠箭头与项目行箭头落在同一条垂直中线上。 */
  padding: 0.1rem 0.35rem 0.1rem calc(0.35rem + 2px);
  border-radius: 7px;
  transition: background 0.15s ease;
}
.project-group-header.is-ungrouped {
  display: none;
}

.project-group-header:hover {
  background: rgba(255, 255, 255, 0.5);
}

.project-group-header:hover .project-group-actions {
  opacity: 1;
}

/* 分组标题：当该分组内的项目存在选中会话时，给标题一层「弱高亮」。
   与另外两级的差异刻意拉开，避免三层选中态糊成一片：
   - 分组标题：淡暖色底 + 左侧 2px 浅色竖条，无描边、无阴影；
   - 项目行  ：较深暖色填充 + 左侧 2px 中等竖条；
   - 会话行  ：白色卡片 + 描边 + 左侧 3px 主色竖条 + 浮起阴影。 */
.project-group-header.is-active {
  background: rgba(184, 149, 106, 0.08);
  box-shadow: inset 2px 0 0 rgba(184, 149, 106, 0.26);
}

.project-group-header.is-active:hover {
  background: rgba(184, 149, 106, 0.13);
}

.project-group-header.is-active .project-group-name {
  color: var(--text);
}

/* 选中态下折叠箭头同步略微提亮，使整行为一个整体。 */
.project-group-header.is-active .project-group-chevron {
  color: var(--text-secondary);
}

.name-part {
  flex: 1;
}
.name-part .project-group-name {
  flex: none;
}

/* 折叠箭头：与项目行的 .project-chevron 使用同一套尺寸（盒 1.45rem / 图标 0.8rem），
   加上上面等价的左内边距，二者的箭头图标落在同一条垂直中线上，
   「分组 → 项目」两级折叠控件在视觉上完全一致。 */
.project-group-chevron {
  flex-shrink: 0;
  width: 1.45rem;
  height: 1.45rem;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  cursor: pointer;
}

.project-group-chevron:hover {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.1);
}

.project-group-chevron svg {
  width: 0.8rem;
  height: 0.8rem;
  transition: transform 0.18s ease;
}

.project-group-chevron svg.collapsed {
  transform: rotate(-90deg);
}

.project-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  letter-spacing: 0.02em;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: auto;
}

.project-group-section.is-ungrouped .project-group-name {
  color: var(--text-faint);
  font-weight: 650;
}

.project-group-count {
  flex-shrink: 0;
  padding: 0 0.35rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1.5;
  margin-left: 5px;
}

/* 分组 tag：提示该行是「分组」而不是项目。
   版式复用 worktree 徽标的胶囊形，配色换成低饱和紫罗兰，
   与 worktree 的绿色、品牌暖棕都拉开距离，且只作弱提示不抢焦点。 */
.project-group-tag {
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

.project-group-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 0.05rem;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.project-group-rename-input {
  flex: 1;
  min-width: 0;
  height: 1.55rem;
  padding: 0 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.35);
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.92);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 700;
  /* 整行已是手型光标，输入框内改回文本光标。 */
  cursor: text;
}

.project-group-rename-input:focus {
  border-color: rgba(184, 149, 106, 0.65);
  outline: none;
}

.project-group-empty {
  margin: 0 0 0.2rem 1.85rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1.5;
}

.project-group-error {
  margin: 0 0 0.25rem 0.35rem;
  color: var(--danger);
  font-size: var(--text-xs);
  font-weight: 650;
  line-height: 1.45;
}

.project-add-group-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}

/* ---------------------------------------------------------------------------
   分组区段的三级缩进与字级层次
   分组标题（第 0 级，保持原位）→ 项目行（第 1 级）→ 会话行（第 2 级）。
   项目名字起始位置 0.65 + 0.1 + 1.25 + 0.2 + 0.875 + 0.35 ≈ 3.425rem，
   会话行起始位置 2.4 + 0.55 + 0.4 ≈ 3.35rem，二者基本对齐，
   使「项目 → 会话」的从属关系一眼可辨。
   字号 / 字重层次：项目名 12.25px·650 > 会话标题 11.375px·500，
   分组标题保持原有的 11.375px·750 区段标签观感。
   仅 .has-groups（存在自定义分组）时生效，未分组时维持原有扁平列表观感。
   --------------------------------------------------------------------------- */

/* 项目行：用 margin 内缩 + 等量减少 padding 的方式收窄高亮 / hover 色带，
   使高亮块明显窄于分组标题行（第 0 级），不再顶到侧栏最左边，
   同时文字起始位置保持不变（0.65 + 0.1 = 0.75，与原 padding-left 一致）。
   右侧同样内缩，使三级内容区右边缘齐平。 */
.project-tree.has-groups .project-group:not(.is-ungrouped) .project-row {
  margin-left: 0.65rem;
  margin-right: 0.15rem;
  padding-left: 0.1rem;
  padding-right: 0.15rem;
}

.project-tree.has-groups
  .project-group:not(.is-ungrouped)
  .project-children-shell {
  margin-left: 2.4rem;
  /* 右侧与项目行保持同一内缩，使分组内三级的右边缘对齐。 */
  margin-right: 0.15rem;
  padding-left: 0.55rem;
}

.project-tree.has-groups .project-group:not(.is-ungrouped) .project-name {
  font-size: var(--text-md);
  font-weight: 650;
}

/* 空分组提示与项目名字起始位置对齐。 */
.project-tree.has-groups
  .project-group:not(.is-ungrouped)
  .project-group-empty {
  margin-left: 3.4rem;
}

/* 会话标题：比所属项目名更小、更轻，形成清晰的从属层级。
   选择器多一层 .session-item，确保能覆盖后文 .session-item.active .session-title
   的同名声明（两者 class 数相同时按源码顺序后者生效）。
   选中态最多与项目名同重，避免会话文字压过父级项目。 */
.project-tree.has-groups
  .project-group:not(.is-ungrouped)
  .session-item
  .session-title {
  font-size: var(--text-sm);
  font-weight: 500;
}

.project-tree.has-groups
  .project-group:not(.is-ungrouped)
  .session-item.active
  .session-title {
  font-weight: 650;
}

.project-tree.has-groups
  .project-group:not(.is-ungrouped)
  .session-rename-input {
  font-size: var(--text-sm);
  font-weight: 600;
}

.project-row {
  position: relative;
  display: grid;
  grid-template-columns: 1.25rem minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.15rem 0.2rem;
  min-height: 2rem;
  padding: 0.15rem 0.35rem;
  border-radius: 8px;
  border: 1px solid transparent;
  border-left-width: 2px;
  cursor: default;
  transition:
    background 0.15s ease,
    border-color 0.15s ease;
}

.project-row:hover {
  background: rgba(255, 255, 255, 0.55);
}

.project-row.active {
  /* background: rgba(184, 149, 106, 0.2);
  border-color: rgba(184, 149, 106, 0.2); */
  border-left: 2px solid rgba(184, 149, 106, 0.45);
  box-shadow: none;
}

.project-group.active:has(.session-item.active) .project-row.active {
  background: rgba(184, 149, 106, 0.2);
  border-color: transparent;
  border-left-color: rgba(184, 149, 106, 0.3);
}

.project-row.active .project-folder-icon {
  opacity: 1;
  color: var(--primary-hover);
}

.project-chevron {
  grid-column: 1;
  flex-shrink: 0;
  width: 1.45rem;
  height: 1.45rem;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
}

.project-chevron:hover:not(:disabled) {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.1);
  transform: none;
}

.project-chevron svg {
  width: 0.8rem;
  height: 0.8rem;
  transition: transform 0.18s ease;
}

.project-chevron svg.collapsed {
  transform: rotate(-90deg);
}

.project-row-main {
  grid-column: 2;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  border: none;
  background: transparent;
  text-align: left;
  padding: 0;
}

.project-folder-icon {
  width: 0.875rem;
  height: 0.875rem;
  flex-shrink: 0;
  color: var(--primary);
  opacity: 0.85;
}

.project-name {
  /* font-size: var(--text-md); */
  font-weight: 700;
  color: var(--text);
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-worktree-badge {
  flex-shrink: 0;
  padding: 0.08rem 0.34rem;
  border: 1px solid rgba(52, 132, 82, 0.24);
  border-radius: 999px;
  background: rgba(52, 132, 82, 0.1);
  color: #348452;
  font-size: 9.5px;
  font-weight: 850;
  letter-spacing: 0.02em;
  line-height: 1.2;
}

.project-meta {
  grid-column: 3;
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-weight: 500;
  line-height: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 4.5rem;
}

.project-row-actions {
  grid-column: 4;
  display: flex;
  opacity: 0;
  transition: opacity 0.15s ease;
  position: absolute;
  background: #ffffff;
  top: 0;
  right: 0;
  height: 100%;
  align-items: center;
  padding: 0 3px;
  border-radius: 6px;
}

.project-row:hover .project-row-actions {
  opacity: 1;
}

.tree-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 5px;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition:
    color 0.12s ease,
    background 0.12s ease;
}

.tree-action-btn:hover:not(:disabled) {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.12);
}

.tree-action-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.tree-action-btn.danger:hover:not(:disabled) {
  color: var(--danger);
  background: var(--danger-light);
}

/* 分组内仍有项目：删除按钮保持可点击（点击后弹出原因说明），
   但降低不透明度表示当前不可执行删除；光标用 help 表示「点击可查看原因」，
   而不是 not-allowed（那会误导用户以为按钮已失效、无需点击）。 */
.tree-action-btn.danger.is-blocked {
  opacity: 0.5;
  cursor: help;
}

.tree-action-btn.danger.is-blocked:hover:not(:disabled) {
  color: var(--text-faint);
  background: rgba(184, 149, 106, 0.12);
}

.tree-action-btn svg {
  width: 0.78rem;
  height: 0.78rem;
}

.session-context-menu {
  position: fixed;
  z-index: 1400;
  min-width: 11.5rem;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--shadow-float);
}

.session-context-menu button {
  width: 100%;
  padding: 0.5rem 0.65rem;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  text-align: left;
}

.session-context-menu button:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.session-context-menu button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.project-children-shell {
  display: grid;
  grid-template-rows: 1fr;
  margin: 0.1rem 0 0.15rem 0.55rem;
  padding: 0.15rem 0 0.15rem 0.65rem;
  border-left: 1px solid rgba(158, 142, 122, 0.18);
  overflow: hidden;
  opacity: 1;
  transition: opacity 0.16s ease;
}

.project-children-shell.collapsed {
  grid-template-rows: 0fr;
  opacity: 0;
  margin-top: 0;
  margin-bottom: 0;
  padding-top: 0;
  padding-bottom: 0;
  border-left-color: transparent;
  pointer-events: none;
}

.project-children {
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.project-group.active:has(.session-item.active)
  .project-children-shell:not(.collapsed) {
  border-left-color: rgba(184, 149, 106, 0.32);
  border-radius: 0 6px 6px 0;
  background: rgba(184, 149, 106, 0.04);
}

.no-sessions-inline {
  font-size: var(--text-sm);
  color: var(--text-faint);
  padding: 0.35rem 0.45rem 0.45rem;
}

.project-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.5rem 0.6rem 0;
  flex-shrink: 0;
}

.project-section-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  flex-shrink: 0;
}

.project-section-heading {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  flex: 0 1 auto;
  min-width: 0;
}

/*
 * 「N 个会话执行中…」：项目标题右侧的胶囊提示（tip 风格）。
 * 版式复用 worktree / 分组徽标的胶囊形（圆角 999px + 极浅底色 + 细描边），
 * 配色用绿点同色系的低饱和绿；左侧一颗呼吸闪烁的小圆点，与项目行绿点同频，
 * 一眼就能把「提示」和「正在跑」关联起来。
 * 不换行、宽度不足时整体收缩并省略文字，右侧操作按钮 flex-shrink:0 不会被挤压。
 */
.project-running-hint {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  /* 元素是 button：清掉浏览器默认外观，只保留胶囊本身 */
  appearance: none;
  -webkit-appearance: none;
  margin: 0;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  padding: 0.05rem 0.4rem 0.05rem 0.34rem;
  border: 1px solid rgba(52, 132, 82, 0.22);
  border-radius: 999px;
  background: rgba(52, 132, 82, 0.09);
  color: #4f8a63;
  font-size: 10.5px;
  font-weight: 750;
  letter-spacing: 0.02em;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.6);
  transition:
    background 0.14s ease,
    border-color 0.14s ease,
    box-shadow 0.14s ease,
    color 0.14s ease;
}

/* 可点击态：hover 加深一档，按下再收一点，明确「这是个能点的开关」 */
.project-running-hint:hover {
  background: rgba(52, 132, 82, 0.15);
  border-color: rgba(52, 132, 82, 0.34);
  color: #3f7a52;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.7),
    0 1px 3px rgba(52, 132, 82, 0.12);
}

.project-running-hint:active {
  transform: translateY(0.5px);
  background: rgba(52, 132, 82, 0.2);
}

.project-running-hint:focus-visible {
  outline: 2px solid rgba(52, 132, 82, 0.45);
  outline-offset: 1px;
}

.project-running-hint-dot {
  flex-shrink: 0;
  width: 0.3rem;
  height: 0.3rem;
  border-radius: 50%;
  background: #4ade80;
  box-shadow: 0 0 0 2px rgba(74, 222, 128, 0.18);
  animation: session-generating-pulse 1.4s ease-in-out infinite;
}

.project-running-hint-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.project-section-title {
  flex-shrink: 0;
  font-size: var(--text-base);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.project-sort-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition:
    color 0.12s ease,
    background 0.12s ease;
}

.project-sort-btn:hover:not(:disabled) {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.12);
}

.project-sort-btn:disabled {
  cursor: not-allowed;
  opacity: 0.42;
}

.project-sort-btn svg {
  width: 0.88rem;
  height: 0.88rem;
}

.project-add-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition:
    color 0.12s ease,
    background 0.12s ease;
  box-shadow: none;
}

.project-add-btn:hover:not(:disabled) {
  color: var(--text-secondary);
  background: rgba(184, 149, 106, 0.12);
}

.project-add-btn.disabled {
  cursor: not-allowed;
  opacity: 0.42;
  color: var(--text-faint);
}

.project-add-btn.disabled:hover {
  background: transparent;
  color: var(--text-faint);
}

.project-add-btn svg {
  width: 0.82rem;
  height: 0.82rem;
}

.session-item {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  /* min-height: 2rem; */
  height: 30px;
  padding: 0.32rem 0.4rem;
  border-radius: 6px;
  cursor: pointer;
  border: 1px solid transparent;
  border-left: 2px solid transparent;
  transition:
    background 0.12s ease,
    border-color 0.12s ease;
}

.session-item:hover {
  background: rgba(255, 255, 255, 0.5);
}

.session-item.active {
  background: var(--surface-raised);
  border-color: rgba(184, 149, 106, 0.45);
  border-left: 3px solid var(--primary);
  box-shadow: var(--shadow-raised-sm);
}

.session-item.renaming {
  background: rgba(255, 255, 255, 0.72);
  border-color: rgba(184, 149, 106, 0.32);
  cursor: default;
}

.session-body {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.session-generating-dot {
  flex-shrink: 0;
  width: 0.4rem;
  height: 0.4rem;
  border-radius: 50%;
  background: #4ade80;
  animation: session-generating-pulse 1.4s ease-in-out infinite;
}

.session-title {
  flex: 1;
  min-width: 0;
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-item.active .session-title {
  color: var(--text);
  font-weight: 750;
}

.session-rename-input {
  flex: 1;
  min-width: 0;
  height: 1.55rem;
  padding: 0 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.35);
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.9);
  color: var(--text);
  font-size: var(--text-md);
  font-weight: 650;
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.08);
}

.session-rename-input:focus {
  border-color: rgba(184, 149, 106, 0.65);
  outline: none;
}

.session-time {
  flex-shrink: 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-weight: 500;
  opacity: 0;
  transition: opacity 0.12s ease;
}

.session-item:hover .session-time {
  opacity: 1;
}

.session-actions {
  display: flex;
  align-items: center;
  gap: 0.05rem;
  width: 0;
  overflow: hidden;
  opacity: 0;
  flex-shrink: 0;
  transition:
    width 0.12s ease,
    opacity 0.12s ease;
}

.session-item:hover .session-actions {
  width: 5.7rem;
  opacity: 1;
}

.session-loading-indicator {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-height: 30px;
  margin: 0.1rem 0.15rem 0.2rem 0;
  padding: 0.32rem 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.12);
  border-left: 2px solid rgba(184, 149, 106, 0.18);
  border-radius: 7px;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.72),
    rgba(250, 244, 235, 0.5)
  );
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72);
  color: var(--text-faint);
}

.session-loading-spinner {
  flex-shrink: 0;
  width: 0.78rem;
  height: 0.78rem;
  border-radius: 50%;
  border: 2px solid rgba(184, 149, 106, 0.2);
  border-top-color: var(--primary);
  border-right-color: rgba(184, 149, 106, 0.42);
  animation: sidebar-session-loading-spin 0.8s linear infinite;
}

.session-loading-text {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-muted);
  line-height: 1;
}

@keyframes sidebar-session-loading-spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}

@keyframes session-generating-pulse {
  0%,
  100% {
    opacity: 0.55;
    transform: scale(0.88);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}

.no-sessions {
  margin: 1.5rem 0.5rem;
  font-size: var(--text-sm);
  color: var(--text-faint);
  text-align: center;
  line-height: 1.5;
}

.settings-btn {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  width: 100%;
  margin-top: auto;
  padding: 0.55rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 10px;
  background: linear-gradient(
    145deg,
    rgba(255, 252, 247, 0.95),
    rgba(248, 240, 230, 0.85)
  );
  color: var(--text-muted);
  font-size: var(--text-md);
  font-weight: 600;
  letter-spacing: 0.03em;
  cursor: pointer;
  box-shadow:
    var(--shadow-raised-sm),
    inset 0 1px 0 rgba(255, 255, 255, 0.85);
  transition:
    transform 0.18s var(--ease-out),
    box-shadow 0.22s var(--ease-out),
    border-color 0.18s ease,
    background 0.18s ease,
    color 0.18s ease;
}

.settings-btn-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.1rem;
  height: 1.1rem;
  color: var(--primary);
  transition:
    transform 0.35s var(--ease-out),
    color 0.18s ease;
}

.settings-btn-icon svg {
  width: 100%;
  height: 100%;
}

.settings-btn-label {
  line-height: 1;
}

.settings-btn:hover:not(:disabled) {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.45);
  background: linear-gradient(145deg, #fffdf9, #f8f0e6);
  box-shadow:
    var(--shadow-raised-sm),
    0 4px 14px rgba(184, 149, 106, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.95);
  transform: translateY(-1px);
}

.settings-btn:hover:not(:disabled) .settings-btn-icon {
  transform: rotate(48deg);
  color: #a8845c;
}

.settings-btn:active:not(:disabled) {
  transform: translateY(0);
  box-shadow:
    inset 0 2px 4px rgba(184, 149, 106, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.6);
}

.settings-btn:focus-visible {
  outline: 2px solid rgba(184, 149, 106, 0.55);
  outline-offset: 2px;
}

.edit-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1300;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(37, 31, 25, 0.22);
  backdrop-filter: blur(4px);
}

.edit-dialog-motion-enter-active,
.edit-dialog-motion-leave-active {
  transition: opacity 0.2s var(--ease-out);
}

.edit-dialog-motion-enter-active .edit-dialog,
.edit-dialog-motion-leave-active .edit-dialog {
  transition:
    opacity 0.22s var(--ease-out),
    transform 0.22s var(--ease-out);
}

.edit-dialog-motion-enter-from,
.edit-dialog-motion-leave-to {
  opacity: 0;
}

.edit-dialog-motion-enter-from .edit-dialog,
.edit-dialog-motion-leave-to .edit-dialog {
  opacity: 0;
  transform: translateY(12px) scale(0.96);
}

.edit-dialog {
  width: min(31rem, calc(100vw - 3rem));
  border-radius: 16px;
  border: 1px solid rgba(184, 149, 106, 0.24);
  background: linear-gradient(145deg, #fffdf9, #f8f0e6);
  color: var(--text);
  box-shadow:
    0 24px 70px rgba(82, 68, 52, 0.2),
    0 8px 24px rgba(82, 68, 52, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  overflow: hidden;
}

.edit-dialog-header {
  padding: 1rem 1.15rem 0.75rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

.project-sort-backdrop {
  z-index: 1500;
}

/* 「创建分组」弹窗：只有一个名称输入框，比通用编辑弹窗窄一些。 */
.create-group-dialog {
  width: min(24rem, calc(100vw - 3rem));
}

.project-sort-dialog {
  width: min(34rem, calc(100vw - 3rem));
}

.project-sort-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
}

.project-sort-header p {
  margin: 0 0 0.2rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
}

.project-sort-close {
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  border: 0;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-muted);
  font-size: 19px;
  line-height: 1;
  padding: 0;
}

.project-sort-close:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.16);
  color: var(--text);
}

.project-sort-body {
  gap: 0.7rem;
}

.project-sort-hint,
.project-sort-empty {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 650;
  line-height: 1.5;
}

.project-sort-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  max-height: min(55vh, 28rem);
  overflow-y: auto;
  padding: 0.1rem 0.2rem 0.1rem 0;
}

.project-sort-item {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.65rem;
  min-height: 3.25rem;
  padding: 0 0.65rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.72);
  box-shadow:
    0 3px 10px rgba(82, 68, 52, 0.06),
    inset 0 1px 0 rgba(255, 255, 255, 0.85);
  cursor: grab;
  transition:
    border-color 0.14s ease,
    background 0.14s ease,
    box-shadow 0.14s ease,
    opacity 0.14s ease;
}

.project-sort-item:hover {
  border-color: rgba(184, 149, 106, 0.34);
  background: rgba(255, 255, 255, 0.94);
}

.project-sort-item.dragging {
  opacity: 0.5;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: 0 8px 20px rgba(82, 68, 52, 0.12);
}

/* ---------------------------------------------------------------------------
   排序弹窗内的分组区段
   与左侧项目列表保持同一套视觉语言：分组小标题（第 0 级）+ 组内项目卡片（第 1 级）。
   分组小标题本身可拖拽，用于调整分组之间的先后顺序。
   --------------------------------------------------------------------------- */
.project-sort-section {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.project-sort-section + .project-sort-section {
  margin-top: 0.3rem;
}

.project-sort-section-header {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 1.75rem;
  padding: 0.1rem 0.35rem 0.1rem 0.1rem;
  border-radius: 7px;
  cursor: grab;
  transition:
    background 0.14s ease,
    opacity 0.14s ease;
}

.project-sort-section-header:hover {
  background: rgba(184, 149, 106, 0.08);
}

.project-sort-section-header.is-group-dragging {
  opacity: 0.55;
}

/* 「未分组」不是真实分组，因此标题不可拖拽、也不需要抓手图标。 */
.project-sort-section-header.is-ungrouped {
  cursor: default;
}

.project-sort-section-header.is-ungrouped:hover {
  background: transparent;
}

.project-sort-section-title {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 750;
  letter-spacing: 0.02em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-sort-section-header.is-ungrouped .project-sort-section-title {
  color: var(--text-faint);
  font-weight: 650;
}

.project-sort-section-count {
  flex-shrink: 0;
  padding: 0 0.35rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 800;
  line-height: 1.5;
}

/* 标题右侧的上下箭头只在 hover 时出现，保持静态时的清爽。 */
.project-sort-section-header .project-sort-actions {
  margin-left: auto;
  opacity: 0;
  transition: opacity 0.14s ease;
}

.project-sort-section-header:hover .project-sort-actions {
  opacity: 1;
}

.project-sort-section-empty {
  margin: 0 0 0.15rem 0.35rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 650;
  line-height: 1.5;
}

/* 分组内的项目卡片略微收窄并提高左侧内缩，形成「分组 → 项目」的从属层次。 */
.project-sort-item.is-grouped {
  margin-left: 0.85rem;
}

.project-sort-grip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  color: var(--text-faint);
}

.project-sort-grip svg {
  width: 0.95rem;
  height: 1.2rem;
}

.project-sort-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.45rem;
  height: 1.45rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 850;
}

.project-sort-main {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
}

.project-sort-main strong,
.project-sort-main small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-sort-main strong {
  color: var(--text);
  font-size: var(--text-md);
  font-weight: 800;
}

.project-sort-main small {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 650;
}

.project-sort-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.1rem;
}

.project-sort-move {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.7rem;
  height: 1.7rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-faint);
  padding: 0;
}

.project-sort-move:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
}

.project-sort-move:disabled {
  cursor: not-allowed;
  opacity: 0.3;
}

.project-sort-move svg {
  width: 0.95rem;
  height: 0.95rem;
}

.edit-dialog-header h2 {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 800;
  color: var(--text);
}

.edit-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  padding: 1rem 1.15rem;
}

.edit-field {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-muted);
}

.edit-field-title-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 0.5rem;
}

.edit-field-markdown-ref {
  color: var(--text-link);
  font-size: var(--text-xs);
  font-weight: 700;
  text-decoration: none;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
  cursor: pointer;
  transition:
    color 0.12s ease,
    border-color 0.12s ease;
}

.edit-field-markdown-ref:hover {
  color: var(--primary-hover);
  border-bottom-color: rgba(143, 107, 66, 0.55);
}

.edit-input,
.edit-textarea {
  width: 100%;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.78);
  color: var(--text);
  font: inherit;
  font-weight: 600;
  box-shadow:
    inset 0 1px 2px rgba(82, 68, 52, 0.06),
    0 1px 0 rgba(255, 255, 255, 0.9);
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease,
    background 0.15s ease;
}

.edit-input {
  height: 2.35rem;
  padding: 0 0.75rem;
}

.edit-path-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.edit-path-row .edit-input {
  flex: 1;
  min-width: 0;
}

/* 模型生成中：项目路径不可编辑，视觉上必须明确置灰（否则会被 .edit-input 的白色背景+正常字色掩盖） */
.edit-path-row .edit-input:disabled {
  cursor: not-allowed;
  color: var(--text-faint);
  -webkit-text-fill-color: var(--text-faint);
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(244, 238, 229, 0.92);
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
  opacity: 1;
}

/* Git 地址为只读展示：保持与项目路径一致的置灰观感，明确不可编辑 */
.edit-path-row .edit-input[readonly] {
  cursor: default;
  color: var(--text-faint);
  -webkit-text-fill-color: var(--text-faint);
  border-color: rgba(184, 149, 106, 0.16);
  background: rgba(244, 238, 229, 0.92);
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
  opacity: 1;
}

.edit-path-browse-btn {
  flex-shrink: 0;
  height: 2.35rem;
  padding: 0 0.75rem;
  border-radius: 10px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.72);
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 750;
  cursor: pointer;
  box-shadow:
    0 2px 7px rgba(82, 68, 52, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  transition:
    transform 0.15s ease,
    box-shadow 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.edit-path-browse-btn:hover:not(:disabled) {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.38);
  background: rgba(255, 255, 255, 0.92);
  transform: translateY(-1px);
}

.edit-path-browse-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  transform: none;
  box-shadow: none;
}

/* 「拉取git仓库」：仅在项目路径已不存在时出现，视觉上比「选择文件夹」更强调恢复动作 */
.edit-git-pull-btn {
  border-color: rgba(184, 149, 106, 0.5);
  background: linear-gradient(145deg, var(--primary), var(--primary-hover));
  color: #fff;
  box-shadow:
    0 4px 12px rgba(184, 149, 106, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

.edit-git-pull-btn:hover:not(:disabled) {
  color: #fff;
  border-color: rgba(184, 149, 106, 0.62);
  background: linear-gradient(145deg, var(--primary-hover), #9d7449);
}

/* 「配置git」：仅非 Git 项目出现，与「拉取git仓库」一样贴在 git 地址右侧 */
.edit-git-init-btn {
  border-color: rgba(184, 149, 106, 0.4);
  background: linear-gradient(145deg, #fffaf2, #f3e7d6);
  color: var(--primary-hover);
}

.edit-git-init-btn:hover:not(:disabled) {
  color: #fff;
  border-color: rgba(184, 149, 106, 0.62);
  background: linear-gradient(145deg, var(--primary), var(--primary-hover));
}

.git-init-backdrop {
  /* 「配置git」是从编辑项目弹窗里再叠一层，需盖在它之上 */
  z-index: 1400;
}

/* 「删除git配置」：仅 Git 项目出现，位置与「配置git」一致，用 danger 色提示这是破坏性操作 */
.edit-git-remove-btn {
  border-color: rgba(198, 74, 74, 0.32);
  background: linear-gradient(145deg, #fff7f6, #f6e4e2);
  color: #b64a4a;
}

.edit-git-remove-btn:hover:not(:disabled) {
  color: #fff;
  border-color: rgba(198, 74, 74, 0.55);
  background: linear-gradient(145deg, #cf5f5f, #b64a4a);
}

.git-remove-backdrop {
  /* 同样叠在编辑项目弹窗之上 */
  z-index: 1400;
}

.git-remove-dialog {
  width: min(29rem, calc(100vw - 3rem));
}

.git-remove-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 650;
  line-height: 1.6;
}

.git-remove-warning {
  margin: 0;
  color: var(--danger);
  font-size: var(--text-sm);
  font-weight: 700;
  line-height: 1.55;
}

/* 顺带把要删掉的那个仓库地址展示出来，避免用户删错项目 */
.git-remove-address {
  margin: 0;
  padding: 0.45rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 9px;
  background: rgba(244, 238, 229, 0.7);
  color: var(--text-faint);
  font-size: var(--text-sm);
  font-weight: 600;
  word-break: break-all;
}

.git-init-dialog {
  width: min(27rem, calc(100vw - 3rem));
}

.git-init-hint {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 650;
  line-height: 1.55;
}

.edit-textarea {
  min-height: 7rem;
  resize: vertical;
  padding: 0.65rem 0.75rem;
  line-height: 1.5;
}

.move-session-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 650;
  line-height: 1.55;
}

.move-project-options {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  max-height: min(18rem, 42vh);
  overflow-y: auto;
  padding: 0.2rem 0.25rem 0.2rem 0;
}

.move-project-option {
  display: grid;
  grid-template-columns: 2rem minmax(0, 1fr) 1.35rem;
  align-items: center;
  gap: 0.7rem;
  width: 100%;
  min-height: 3.35rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 13px;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.84),
    rgba(250, 246, 239, 0.64)
  );
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  box-shadow:
    0 2px 8px rgba(82, 68, 52, 0.06),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  transition:
    transform 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease,
    box-shadow 0.15s ease,
    color 0.15s ease;
}

.move-project-option:hover {
  transform: translateY(-1px);
  border-color: rgba(184, 149, 106, 0.34);
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.96),
    rgba(250, 243, 233, 0.8)
  );
  box-shadow:
    0 8px 18px rgba(82, 68, 52, 0.09),
    inset 0 1px 0 rgba(255, 255, 255, 0.95);
}

.move-project-option.selected {
  border-color: rgba(184, 149, 106, 0.52);
  background: linear-gradient(
    145deg,
    rgba(255, 251, 245, 0.98),
    rgba(245, 233, 218, 0.9)
  );
  color: var(--text);
  box-shadow:
    0 10px 24px rgba(184, 149, 106, 0.18),
    inset 0 0 0 1px rgba(184, 149, 106, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.96);
}

.move-project-option:focus-visible {
  outline: none;
  border-color: rgba(184, 149, 106, 0.58);
  box-shadow:
    0 0 0 3px rgba(184, 149, 106, 0.14),
    0 10px 24px rgba(184, 149, 106, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.96);
}

.move-project-option-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 10px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.78);
}

.move-project-option.selected .move-project-option-icon {
  background: linear-gradient(
    145deg,
    rgba(184, 149, 106, 0.18),
    rgba(184, 149, 106, 0.1)
  );
  color: var(--primary-hover);
}

.move-project-option-icon svg {
  width: 1rem;
  height: 1rem;
}

.move-project-option-main {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
}

.move-project-option-name {
  overflow: hidden;
  color: inherit;
  font-size: var(--text-md);
  font-weight: 800;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.move-project-option-path {
  overflow: hidden;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 650;
  line-height: 1.25;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.move-project-option-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: transparent;
  opacity: 0.55;
  transition:
    background 0.15s ease,
    color 0.15s ease,
    opacity 0.15s ease,
    transform 0.15s ease;
}

.move-project-option.selected .move-project-option-check {
  background: var(--primary);
  color: #fff;
  opacity: 1;
  transform: scale(1.04);
}

.move-project-option-check svg {
  width: 0.75rem;
  height: 0.75rem;
}

.edit-input:focus,
.edit-textarea:focus {
  border-color: rgba(184, 149, 106, 0.55);
  background: rgba(255, 255, 255, 0.94);
  box-shadow:
    0 0 0 3px rgba(184, 149, 106, 0.14),
    inset 0 1px 2px rgba(82, 68, 52, 0.05);
  outline: none;
}

.edit-description-preview {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.48);
}

.edit-description-preview-title {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
}

.edit-description-preview-body {
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.55;
  word-break: break-word;
  max-height: 20rem;
  overflow-y: auto;
}

.edit-description-preview-body :deep(:first-child),
.project-row-tooltip-description :deep(:first-child) {
  margin-top: 0;
}

.edit-description-preview-body :deep(:last-child),
.project-row-tooltip-description :deep(:last-child) {
  margin-bottom: 0;
}

.edit-description-preview-body :deep(p),
.edit-description-preview-body :deep(ul),
.edit-description-preview-body :deep(ol),
.edit-description-preview-body :deep(blockquote),
.edit-description-preview-body :deep(pre),
.project-row-tooltip-description :deep(p),
.project-row-tooltip-description :deep(ul),
.project-row-tooltip-description :deep(ol),
.project-row-tooltip-description :deep(blockquote),
.project-row-tooltip-description :deep(pre) {
  margin: 0.45em 0;
}

.edit-description-preview-body :deep(ul),
.edit-description-preview-body :deep(ol),
.project-row-tooltip-description :deep(ul),
.project-row-tooltip-description :deep(ol) {
  padding-left: 1.35em;
}

.edit-description-preview-body :deep(a),
.project-row-tooltip-description :deep(a) {
  color: var(--text-link);
  font-weight: 700;
  text-decoration: none;
  border-bottom: 1px solid rgba(143, 107, 66, 0.28);
}

.edit-description-preview-body :deep(a:not([href])),
.project-row-tooltip-description :deep(a:not([href])) {
  cursor: auto;
}

.edit-description-preview-body :deep(code),
.project-row-tooltip-description :deep(code) {
  padding: 0.12em 0.32em;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-text);
  font-size: 0.9em;
}

.edit-description-preview-body :deep(pre),
.project-row-tooltip-description :deep(pre) {
  padding: 0.65rem 0.75rem;
  border-radius: 8px;
  background: #2a2622e8;
  overflow-x: auto;
}

.edit-description-preview-body :deep(pre code),
.project-row-tooltip-description :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-panel-text);
}

.edit-description-preview-body :deep(blockquote),
.project-row-tooltip-description :deep(blockquote) {
  padding: 0.3em 0.75em;
  border-left: 3px solid var(--primary);
  background: var(--primary-light);
  color: var(--text-secondary);
}

.edit-description-preview-body :deep(p:has(> img:only-child)),
.project-row-tooltip-description :deep(p:has(> img:only-child)) {
  margin: 0.75em 0;
}

.edit-description-preview-body :deep(img),
.project-row-tooltip-description :deep(img) {
  display: block;
  width: auto;
  max-width: min(100%, 8rem);
  max-height: min(48vh, 24rem);
  margin: 0.65em 0;
  padding: 0.38rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 12px;
  background: linear-gradient(
    145deg,
    rgba(255, 255, 255, 0.96),
    rgba(250, 246, 239, 0.86)
  );
  object-fit: contain;
  cursor: zoom-in;
  user-select: none;
  transition:
    transform 0.18s var(--ease-out),
    box-shadow 0.18s var(--ease-out),
    border-color 0.18s ease;
  box-shadow:
    0 12px 28px rgba(82, 68, 52, 0.13),
    0 2px 8px rgba(82, 68, 52, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.86);
}

.edit-description-preview-body :deep(img:hover) {
  border-color: rgba(184, 149, 106, 0.42);
  box-shadow:
    0 16px 36px rgba(82, 68, 52, 0.17),
    0 4px 12px rgba(82, 68, 52, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  transform: translateY(-1px);
}

.edit-error {
  margin: -0.2rem 0 0;
  color: var(--danger);
  font-size: var(--text-sm);
  font-weight: 600;
}

.edit-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  padding: 0.85rem 1.15rem 1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.14);
}

.edit-dialog-btn {
  min-width: 5.25rem;
  height: 2.25rem;
  padding: 0 0.9rem;
  border-radius: 10px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.7);
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 750;
  cursor: pointer;
  box-shadow:
    0 2px 7px rgba(82, 68, 52, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
  transition:
    transform 0.15s ease,
    box-shadow 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.edit-dialog-btn:hover {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.38);
  background: rgba(255, 255, 255, 0.9);
  transform: translateY(-1px);
}

.edit-dialog-btn.primary {
  color: #fff;
  border-color: rgba(184, 149, 106, 0.5);
  background: linear-gradient(145deg, var(--primary), var(--primary-hover));
  box-shadow:
    0 6px 16px rgba(184, 149, 106, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

.edit-dialog-btn.primary:hover {
  color: #fff;
  background: linear-gradient(145deg, var(--primary-hover), #9d7449);
}

/* 危险动作（删除 git 配置）：与主按钮同形，只把主色换成 danger，避免误点 */
.edit-dialog-btn.danger {
  color: #fff;
  border-color: rgba(198, 74, 74, 0.5);
  background: linear-gradient(145deg, #cf5f5f, #b64a4a);
  box-shadow:
    0 6px 16px rgba(182, 74, 74, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.24);
}

.edit-dialog-btn.danger:hover:not(:disabled) {
  color: #fff;
  background: linear-gradient(145deg, #bd5151, #a13e3e);
}

.edit-dialog-btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
  transform: none;
  box-shadow: none;
}

.project-row-tooltip {
  position: fixed;
  z-index: 1200;
  width: max-content;
  max-width: min(16rem, 52vw);
  padding: 0.45rem 0.6rem;
  border-radius: 8px;
  border: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.45;
  box-shadow:
    0 8px 24px rgba(82, 68, 52, 0.12),
    0 2px 6px rgba(82, 68, 52, 0.08);
  pointer-events: none;
}

.project-row-tooltip::before {
  content: "";
  position: absolute;
  left: -6px;
  top: 50%;
  width: 10px;
  height: 10px;
  border-left: 1px solid rgba(184, 149, 106, 0.22);
  border-bottom: 1px solid rgba(184, 149, 106, 0.22);
  background: rgba(255, 255, 255, 0.98);
  transform: translateY(-50%) rotate(45deg);
}

.project-row-tooltip.interactive {
  pointer-events: auto;
  padding: 0.55rem 0.65rem 0.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

/* 含项目介绍时放宽浮层宽度，让 Markdown 段落 / 列表更好读；
   技能提示单独展示时维持原有的窄条观感。 */
.project-row-tooltip:has(.project-row-tooltip-description) {
  max-width: min(20rem, 60vw);
}

/*
 * 项目介绍：与技能提示在同一个浮层里纵向排布，因此不存在两个提示框互相遮挡的问题。
 * 排版规则直接复用编辑弹窗里的 Markdown 预览（同名 .edit-description-preview-body），
 * 保证「悬浮看到的介绍」与「编辑时的预览」观感完全一致；这里只补充分隔线与高度上限。
 */
.project-row-tooltip-description {
  /* 长介绍内部滚动，避免浮层纵向撑出可视区域 */
  max-height: min(42vh, 22rem);
  overflow-y: auto;
}

.project-row-tooltip-description:not(:only-child) {
  padding-bottom: 0.45rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

.project-row-tooltip-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.project-row-tooltip-dismiss {
  display: block;
  margin: 0.45rem 0 0 auto;
  padding: 0.15rem 0.45rem;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  box-shadow: none;
}

.project-row-tooltip-dismiss:hover {
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.1);
  transform: none;
}
</style>

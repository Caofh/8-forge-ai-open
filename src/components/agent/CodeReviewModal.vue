<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import MessageContent from "./MessageContent.vue";
import DiffView from "./DiffView.vue";
import type { MessageAttachment } from "@shared/agents/types";
import {
  DEFAULT_CR_RULE_ID,
  DEFAULT_CR_RULES,
  type CodeReviewRule,
} from "@shared/agents/code-review-rules";
import type {
  AgentCodeReviewChange,
  AgentCodeReviewPreview,
  AgentCodeReviewResult,
  AgentCodeReviewScope,
  AgentGitBranchesResult,
} from "@shared/bridge/ipc";

const i18n = useI18n({ useScope: "global" });
const { t } = i18n;
const reviewLocale = computed(() => i18n.locale.value === "en" ? "en" : "zh-CN");

const props = defineProps<{
  open: boolean;
  projectId: string;
  projectName: string;
  rootPath?: string;
}>();

const branches = ref<AgentGitBranchesResult>({
  current: "",
  branches: [],
  localBranches: [],
});
const sourceBranch = ref("");
const targetBranch = ref("");
// 目标分支是否被用户手动选择过；未手动选择时，切换源分支会自动跟随其基线分支。
const targetBranchTouched = ref(false);
const defaultReviewRules = computed(() => t("agent.codeReviewDefaultRules"));
const rules = ref(defaultReviewRules.value);
const ruleLibrary = ref<CodeReviewRule[]>([]);
const selectedRuleId = ref("");
const rulesDialogOpen = ref(false);
const loadingBranches = ref(false);
const previewLoading = ref(false);
const scopeLoading = ref(false);
const reviewLoading = ref(false);
const refreshLoading = ref(false);
const cancellingReview = ref(false);
const error = ref("");
const scope = ref<AgentCodeReviewScope | null>(null);
const scopeConfirmed = ref(false);
const preview = ref<AgentCodeReviewPreview | null>(null);
const result = ref<AgentCodeReviewResult | null>(null);
const reviewCancelled = ref(false);
const reviewRunId = ref("");
const reviewRunProjectId = ref("");
const reviewReasoning = ref("");
const reviewStreamText = ref("");
const reviewProgressMessage = ref("");
const reviewToolEvents = ref<Array<{ name: string; status: "running" | "done"; message?: string }>>([]);
const reviewActivity = ref<Array<{
  id: string;
  kind: "status" | "tool" | "reasoning" | "text";
  label: string;
  content: string;
  state?: "running" | "done";
}>>([]);
const reviewAddedToChat = ref(false);
const reviewCopied = ref(false);
const reviewImageGenerating = ref(false);
const reviewImageSaved = ref(false);
const activeDiffPath = ref<string | null>(null);
const activeDiffChange = computed(
  () =>
    preview.value?.changes.find(
      (change) => change.path === activeDiffPath.value,
    ) ?? null,
);
const activeTab = ref<"commits" | "changes">("commits");
const changeRowRefs = new Map<string, HTMLElement>();
const conflictChanges = computed(() =>
  preview.value?.changes.filter((change) => change.conflict) ?? [],
);
const reviewStreamContentRef = ref<HTMLElement | null>(null);
const reviewResultContentRef = ref<HTMLElement | null>(null);
const reviewSearchQuery = ref("");
const reviewSearchMatchCount = ref(0);
const reviewSearchActiveIndex = ref(0);
const reviewSearchInputRef = ref<HTMLInputElement | null>(null);
const reviewSearchRootRef = ref<HTMLElement | null>(null);
const leftSearchQuery = ref("");
const leftSearchActiveIndex = ref(0);
const leftSearchRootRef = ref<HTMLElement | null>(null);
let reviewExecutionVersion = 0;

function formatCommitDate(date?: string) {
  if (!date) return t("agent.codeReviewUnknownTime");
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
  if (match) {
    const [, year, month, day, hours, minutes, seconds] = match;
    return `${year}:${month}:${day} ${hours}:${minutes}:${seconds}`;
  }
  return date;
}

type LeftSearchMatch = {
  kind: "commits" | "changes";
  index: number;
};

function setChangeRowRef(path: string, element: unknown) {
  if (element instanceof HTMLElement) changeRowRefs.set(path, element);
  else changeRowRefs.delete(path);
}

async function revealFirstConflict() {
  const firstConflict = conflictChanges.value[0];
  if (!firstConflict) return;
  activeTab.value = "changes";
  await nextTick();
  const row = changeRowRefs.get(firstConflict.path);
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
}

function setReviewStreamContentRef(element: unknown) {
  reviewStreamContentRef.value =
    element instanceof HTMLElement ? element : null;
}

function setReviewResultContentRef(element: unknown) {
  reviewResultContentRef.value = element instanceof HTMLElement ? element : null;
}

function setReviewSearchRootRef(element: unknown) {
  reviewSearchRootRef.value = element instanceof HTMLElement ? element : null;
}

function setLeftSearchRootRef(element: unknown) {
  leftSearchRootRef.value = element instanceof HTMLElement ? element : null;
}

const leftSearchMatches = computed<LeftSearchMatch[]>(() => {
  const query = leftSearchQuery.value.trim().toLocaleLowerCase();
  if (!query || !preview.value) return [];
  const matches: LeftSearchMatch[] = [];
  preview.value.commits.forEach((commit, index) => {
    const searchable = [commit.hash, commit.shortHash, commit.subject, commit.author, formatCommitDate(commit.date)]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    if (searchable.includes(query)) matches.push({ kind: "commits", index });
  });
  preview.value.changes.forEach((change, index) => {
    const searchable = [change.status, change.path, change.binary ? t("agent.codeReviewBinary") : ""]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    if (searchable.includes(query)) matches.push({ kind: "changes", index });
  });
  return matches;
});

async function focusLeftSearchMatch(behavior: ScrollBehavior = "smooth") {
  const matches = leftSearchMatches.value;
  if (!matches.length) return;
  leftSearchActiveIndex.value =
    (leftSearchActiveIndex.value + matches.length) % matches.length;
  const match = matches[leftSearchActiveIndex.value];
  activeTab.value = match.kind;
  await nextTick();
  const root = leftSearchRootRef.value;
  if (!root) return;
  root.querySelectorAll<HTMLElement>("[data-cr-left-search-item]").forEach((item) =>
    item.classList.remove("is-search-match"),
  );
  const target = root.querySelector<HTMLElement>(
    `[data-cr-left-search-kind="${match.kind}"][data-cr-left-search-index="${match.index}"]`,
  );
  target?.classList.add("is-search-match");
  target?.scrollIntoView({ behavior, block: "center", inline: "nearest" });
}

function searchLeftOverview() {
  leftSearchActiveIndex.value = 0;
  if (!leftSearchMatches.value.length) {
    leftSearchRootRef.value
      ?.querySelectorAll<HTMLElement>("[data-cr-left-search-item]")
      .forEach((item) => item.classList.remove("is-search-match"));
    return;
  }
  void focusLeftSearchMatch();
}

function moveLeftSearchMatch(offset: number) {
  if (!leftSearchMatches.value.length) return;
  leftSearchActiveIndex.value =
    (leftSearchActiveIndex.value + offset + leftSearchMatches.value.length)
    % leftSearchMatches.value.length;
  void focusLeftSearchMatch();
}

function clearLeftSearch() {
  leftSearchQuery.value = "";
  leftSearchActiveIndex.value = 0;
  leftSearchRootRef.value
    ?.querySelectorAll<HTMLElement>("[data-cr-left-search-item]")
    .forEach((item) => item.classList.remove("is-search-match"));
}

function clearReviewSearchHighlights() {
  const root = reviewSearchRootRef.value;
  if (!root) return;
  root
    .querySelectorAll<HTMLElement>("mark[data-cr-search-highlight]")
    .forEach((mark) => mark.replaceWith(document.createTextNode(mark.textContent ?? "")));
  root.normalize();
  reviewSearchMatchCount.value = 0;
  reviewSearchActiveIndex.value = 0;
}

function focusActiveReviewSearchMatch(behavior: ScrollBehavior = "smooth") {
  const root = reviewSearchRootRef.value;
  if (!root) return;
  const matches = Array.from(
    root.querySelectorAll<HTMLElement>("mark[data-cr-search-highlight]"),
  );
  matches.forEach((match, index) =>
    match.classList.toggle("is-active", index === reviewSearchActiveIndex.value),
  );
  matches[reviewSearchActiveIndex.value]?.scrollIntoView({
    behavior,
    block: "center",
    inline: "nearest",
  });
}

async function searchReviewResult() {
  await nextTick();
  const root = reviewSearchRootRef.value;
  clearReviewSearchHighlights();
  const query = reviewSearchQuery.value.trim();
  if (!root || !query) return;

  const normalizedQuery = query.toLocaleLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const value = node.nodeValue ?? "";
      const parent = node.parentElement;
      if (
        !value.toLocaleLowerCase().includes(normalizedQuery)
        || !parent
        || parent.closest("mark[data-cr-search-highlight], script, style")
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    textNodes.push(current as Text);
    current = walker.nextNode();
  }

  let matchCount = 0;
  textNodes.forEach((textNode) => {
    const value = textNode.nodeValue ?? "";
    const normalizedValue = value.toLocaleLowerCase();
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    let matchIndex = normalizedValue.indexOf(normalizedQuery, cursor);
    while (matchIndex >= 0) {
      if (matchIndex > cursor) fragment.append(value.slice(cursor, matchIndex));
      const mark = document.createElement("mark");
      mark.dataset.crSearchHighlight = "true";
      mark.textContent = value.slice(matchIndex, matchIndex + query.length);
      fragment.append(mark);
      matchCount += 1;
      cursor = matchIndex + query.length;
      matchIndex = normalizedValue.indexOf(normalizedQuery, cursor);
    }
    if (cursor < value.length) fragment.append(value.slice(cursor));
    textNode.replaceWith(fragment);
  });

  reviewSearchMatchCount.value = matchCount;
  reviewSearchActiveIndex.value = 0;
  focusActiveReviewSearchMatch();
}

function moveReviewSearchMatch(offset: number) {
  if (!reviewSearchMatchCount.value) {
    void searchReviewResult();
    return;
  }
  reviewSearchActiveIndex.value =
    (reviewSearchActiveIndex.value + offset + reviewSearchMatchCount.value)
    % reviewSearchMatchCount.value;
  focusActiveReviewSearchMatch();
}

function clearReviewSearch() {
  reviewSearchQuery.value = "";
  clearReviewSearchHighlights();
  reviewSearchInputRef.value?.focus();
}

type BranchSelectKind = "source" | "target";
const openBranchSelect = ref<BranchSelectKind | null>(null);
const branchSearch = ref<Record<BranchSelectKind, string>>({
  source: "",
  target: "",
});
const branchSearchInputRefs = ref<
  Record<BranchSelectKind, HTMLInputElement | null>
>({ source: null, target: null });
const branchOptionRefs = new Map<string, HTMLButtonElement>();
const branchSelects = [
  { kind: "source" as const, labelKey: "agent.codeReviewSourceBranch", placeholderKey: "agent.codeReviewSelectSourceBranch" },
  { kind: "target" as const, labelKey: "agent.codeReviewTargetBranch", placeholderKey: "agent.codeReviewSelectTargetBranch" },
];

const localBranches = computed(() => branches.value.localBranches ?? []);
const remoteBranches = computed(() => branches.value.branches ?? []);
const allBranches = computed(() =>
  Array.from(new Set([...localBranches.value, ...remoteBranches.value])),
);
const branchGroups = computed(() => [
  { key: "local" as const, label: t("agent.codeReviewLocalBranch"), branches: localBranches.value },
  { key: "remote" as const, label: t("agent.codeReviewRemoteBranch"), branches: remoteBranches.value },
]);
const filteredBranchGroups = computed(() => {
  const query = branchSearch.value[openBranchSelect.value ?? "source"]
    .trim()
    .toLocaleLowerCase();
  return branchGroups.value.map((group) => ({
    ...group,
    branches: query
      ? group.branches.filter((branch) =>
          `${branch} ${branchLabel(branch)}`.toLocaleLowerCase().includes(query),
        )
      : group.branches,
  }));
});
const isScopeReady = computed(() => Boolean(
  scope.value?.allowed
  && (!scope.value.requiresConfirmation || scopeConfirmed.value),
));
const canStartReview = computed(() =>
  Boolean(
    sourceBranch.value &&
    targetBranch.value &&
    isScopeReady.value &&
    !scopeLoading.value &&
    !previewLoading.value &&
    !reviewLoading.value &&
    !refreshLoading.value &&
    !cancellingReview.value,
  ),
);
const isBusy = computed(() =>
  scopeLoading.value
  || previewLoading.value
  || reviewLoading.value
  || refreshLoading.value
  || cancellingReview.value,
);
/**
 * 阶段二「AI 审查」是否正在执行（含终止中）。
 * 用于向上广播运行状态：审查执行期间外部需要禁用模块切换，
 * 否则 AgentPanel 被卸载会连带销毁本弹窗、中断正在进行的审查请求。
 */
const isReviewExecuting = computed(() => reviewLoading.value || cancellingReview.value);
const scopeStatusClass = computed(() => scope.value?.level ?? "checking");

function formatScopeBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatScopeSummary(value: AgentCodeReviewScope) {
  return `${t("agent.codeReviewScopeSummary", {
    commits: value.commitCount,
    files: value.changedFiles,
    additions: value.additions,
    deletions: value.deletions,
    diff: formatScopeBytes(value.diffBytes),
  })}`;
}

function scopeReasonText(value: AgentCodeReviewScope) {
  const messages: Record<string, string> = {
    UNRELATED_HISTORIES: t("agent.codeReviewScopeUnrelated"),
    TARGET_NOT_ANCESTOR: t("agent.codeReviewScopeTargetNotAncestor"),
    NO_CHANGES: t("agent.codeReviewScopeNoChanges"),
    TOO_MANY_COMMITS: t("agent.codeReviewScopeTooManyCommits"),
    TOO_MANY_FILES: t("agent.codeReviewScopeTooManyFiles"),
    TOO_MANY_LINES: t("agent.codeReviewScopeTooManyLines"),
    DIFF_TOO_LARGE: t("agent.codeReviewScopeDiffTooLarge"),
    FILE_DIFF_TOO_LARGE: t("agent.codeReviewScopeFileDiffTooLarge"),
    TOO_MANY_BINARY_FILES: t("agent.codeReviewScopeTooManyBinaryFiles"),
  };
  return value.reasonCodes.map((code) => messages[code] ?? code).join(t("agent.codeReviewScopeReasonSeparator"));
}

let scopeRequestVersion = 0;
async function refreshCodeReviewScope() {
  const requestVersion = ++scopeRequestVersion;
  const projectId = props.projectId;
  const source = sourceBranch.value;
  const target = targetBranch.value;
  scope.value = null;
  scopeConfirmed.value = false;
  preview.value = null;
  result.value = null;
  error.value = "";
  scopeLoading.value = false;
  if (!projectId || !source || !target) return;
  if (source === target) {
    error.value = t("agent.codeReviewScopeSameBranch");
    return;
  }
  scopeLoading.value = true;
  try {
    const nextScope = await bridge.agent.getCodeReviewScope(projectId, source, target);
    if (
      requestVersion !== scopeRequestVersion
      || projectId !== props.projectId
      || source !== sourceBranch.value
      || target !== targetBranch.value
    ) return;
    scope.value = nextScope;
    if (!nextScope.allowed) {
      error.value = t("agent.codeReviewScopeBlocked", {
        summary: formatScopeSummary(nextScope),
        reason: scopeReasonText(nextScope),
      });
    }
  } catch (cause) {
    if (requestVersion !== scopeRequestVersion) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (requestVersion === scopeRequestVersion) scopeLoading.value = false;
  }
}

function branchLabel(branch: string) {
  return branch.startsWith("origin/")
    ? `${branch} (${t("agent.codeReviewRemote")})`
    : `${branch} (${t("agent.codeReviewLocal")})`;
}

function branchValue(kind: BranchSelectKind) {
  return kind === "source" ? sourceBranch.value : targetBranch.value;
}

function setBranchSearchInputRef(kind: BranchSelectKind, element: unknown) {
  branchSearchInputRefs.value[kind] =
    element instanceof HTMLInputElement ? element : null;
}

function branchOptionRefKey(kind: BranchSelectKind, branch: string) {
  return `${kind}:${branch}`;
}

function setBranchOptionRef(
  kind: BranchSelectKind,
  branch: string,
  element: unknown,
) {
  const key = branchOptionRefKey(kind, branch);
  if (element instanceof HTMLButtonElement) branchOptionRefs.set(key, element);
  else branchOptionRefs.delete(key);
}

function revealSelectedBranch(kind: BranchSelectKind) {
  const selected = branchValue(kind);
  if (!selected) return;
  branchOptionRefs
    .get(branchOptionRefKey(kind, selected))
    ?.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
}

function closeBranchSelect() {
  openBranchSelect.value = null;
}

async function toggleBranchSelect(kind: BranchSelectKind) {
  if (loadingBranches.value || isBusy.value) return;
  if (openBranchSelect.value === kind) {
    closeBranchSelect();
    return;
  }
  branchSearch.value[kind] = "";
  openBranchSelect.value = kind;
  await nextTick();
  revealSelectedBranch(kind);
  branchSearchInputRefs.value[kind]?.focus({ preventScroll: true });
}

async function selectBranch(kind: BranchSelectKind, branch: string) {
  if (kind === "source") {
    sourceBranch.value = branch;
    // 源分支变化时，若目标分支是自动跟随的（未手动选择），则重新解析其真实基线。
    if (!targetBranchTouched.value) {
      targetBranch.value = inferBaselineBranch(branch, allBranches.value);
      // 优先请求后端基于 git 祖先关系解析的真实基线，让目标跟随源分支真正派生来源。
      try {
        const baseline = await bridge.agent.resolveBranchBaseline(
          props.projectId,
          branch,
        );
        if (!targetBranchTouched.value && sourceBranch.value === branch) {
          targetBranch.value = inferBaselineBranch(
            branch,
            allBranches.value,
            baseline,
          );
        }
      } catch {
        // 后端解析失败时保留当前本地推断结果（trunk 兜底）。
      }
    }
  } else {
    targetBranch.value = branch;
    targetBranchTouched.value = true;
  }
  closeBranchSelect();
}

/**
 * 推断某个源分支的“基线分支”：默认取当前源分支的基线（派生自哪个分支）。
 * 优先级：
 * 1. 优先使用后端基于 git 祖先关系推断出的真实基线（dataBaseline 且存在于候选列表中）；
 * 2. 否则回退到常见的 trunk 分支（main / master / develop / development / origin/...）；
 * 3. 仍然找不到时回退到第一个可用候选分支。
 */
function inferBaselineBranch(source: string, available: string[], preferredBaseline = "") {
  if (!source) return "";
  const candidates = available.filter((branch) => branch !== source);
  // 优先采用基于 git 祖先关系推断出的真实基线（避免按分支名猜测导致错误）。
  if (preferredBaseline && candidates.includes(preferredBaseline)) {
    return preferredBaseline;
  }
  // 回退：常规 trunk 分支
  const trunk = candidates.find((branch) =>
    /^(main|master|develop|development|origin\/main|origin\/master|origin\/develop)$/.test(
      branch,
    ),
  );
  if (trunk) return trunk;
  return candidates[0] ?? "";
}

function handleBackdropMouseDown(event: MouseEvent) {
  const target = event.target as Element | null;
  if (!target?.closest(".code-review-branch-select")) closeBranchSelect();
}

function chooseDefaults(data: AgentGitBranchesResult) {
  const available = Array.from(
    new Set([...(data.localBranches ?? []), ...(data.branches ?? [])]),
  );
  sourceBranch.value =
    data.current && available.includes(data.current)
      ? data.current
      : (available[0] ?? "");
  // 目标分支默认取“当前源分支的基线分支”（派生自哪个分支）。
  // 优先使用后端基于 git 祖先关系推断出的真实基线（data.baseline）。
  targetBranch.value = inferBaselineBranch(
    sourceBranch.value,
    available,
    data.baseline ?? "",
  );
  // 重新加载/切换源分支后，目标分支视为自动跟随，允许再次自动推断。
  targetBranchTouched.value = false;
}

async function loadBranches() {
  const projectId = props.projectId;
  if (!projectId) return;
  const executionVersion = reviewExecutionVersion;
  loadingBranches.value = true;
  error.value = "";
  try {
    const data = await bridge.agent.listGitBranches(projectId);
    if (executionVersion !== reviewExecutionVersion || projectId !== props.projectId) return;
      branches.value = data;
    if (!sourceBranch.value || !allBranches.value.includes(sourceBranch.value))
      chooseDefaults(data);
  } catch (cause) {
    if (executionVersion !== reviewExecutionVersion || projectId !== props.projectId) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (executionVersion === reviewExecutionVersion && projectId === props.projectId) {
      loadingBranches.value = false;
    }
  }
}

async function loadCodeReviewRules() {
  const executionVersion = reviewExecutionVersion;
  try {
    const availableRules = await bridge.agent.listCodeReviewRules();
    if (executionVersion !== reviewExecutionVersion) return;
    ruleLibrary.value = availableRules;
    const selected = availableRules.find((rule) => rule.id === selectedRuleId.value) ?? availableRules[0];
    if (selected) {
      selectedRuleId.value = selected.id;
      rules.value = displayRuleContent(selected);
    }
  } catch (cause) {
    if (executionVersion !== reviewExecutionVersion) return;
    if (!ruleLibrary.value.length) {
      error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
}

function defaultRuleUsesBundledContent(rule: CodeReviewRule) {
  return rule.id === DEFAULT_CR_RULE_ID && rule.content === DEFAULT_CR_RULES;
}

function displayRuleContent(rule: CodeReviewRule) {
  return defaultRuleUsesBundledContent(rule)
    ? defaultReviewRules.value
    : rule.content;
}

function selectCodeReviewRule(ruleId: string) {
  const selected = ruleLibrary.value.find((rule) => rule.id === ruleId);
  if (!selected) return;
  selectedRuleId.value = selected.id;
  rules.value = displayRuleContent(selected);
}

function resetRunState() {
  reviewExecutionVersion += 1;
  preview.value = null;
  result.value = null;
  activeDiffPath.value = null;
  changeRowRefs.clear();
  activeTab.value = "commits";
  error.value = "";
  reviewCancelled.value = false;
  reviewRunId.value = crypto.randomUUID();
  reviewRunProjectId.value = "";
  reviewReasoning.value = "";
  reviewStreamText.value = "";
  reviewProgressMessage.value = "";
  reviewToolEvents.value = [];
  reviewActivity.value = [];
  reviewAddedToChat.value = false;
  reviewCopied.value = false;
  reviewImageGenerating.value = false;
  reviewImageSaved.value = false;
  reviewSearchQuery.value = "";
  reviewSearchMatchCount.value = 0;
  reviewSearchActiveIndex.value = 0;
  clearLeftSearch();
}

function appendReviewActivity(
  kind: "status" | "tool" | "reasoning" | "text",
  label: string,
  content: string,
  options: { id?: string; state?: "running" | "done"; append?: boolean } = {},
) {
  const id = options.id ?? `${kind}-${crypto.randomUUID()}`;
  const index = reviewActivity.value.findIndex((item) => item.id === id);
  if (index >= 0) {
    reviewActivity.value = reviewActivity.value.map((item, itemIndex) =>
      itemIndex === index
        ? {
            ...item,
            label,
            content: options.append ? `${item.content}${content}` : content,
            state: options.state ?? item.state,
          }
        : item,
    );
    return;
  }
  reviewActivity.value = [
    ...reviewActivity.value,
    { id, kind, label, content, state: options.state },
  ];
}

function scrollReviewStreamToBottom() {
  void nextTick(() => {
    const panel =
      reviewStreamContentRef.value?.querySelector<HTMLElement>(".markdown-body");
    if (!panel) return;
    panel.scrollTop = panel.scrollHeight;
  });
}

function handleReviewProgress(event: import("@shared/bridge/ipc").AgentCodeReviewProgressEvent) {
  if (
    !reviewLoading.value
    || cancellingReview.value
    || event.projectId !== props.projectId
    || event.runId !== reviewRunId.value
  ) return;
  reviewProgressMessage.value = event.message ?? reviewProgressMessage.value;
  if (event.kind === "status") {
    const statusMessage = event.message ?? t("agent.codeReviewProcessing");
    appendReviewActivity("status", t("agent.codeReviewActivityStage"), statusMessage, {
      id: "review-status",
      state: /完成|失败|错误|completed|failed|error/i.test(statusMessage) ? "done" : "running",
    });
  }
  if (event.kind === "reasoning_delta" && event.delta) {
    reviewReasoning.value += event.delta;
    appendReviewActivity("reasoning", t("agent.codeReviewActivityReasoning"), event.delta, {
      id: "review-reasoning",
      append: true,
      state: "running",
    });
  }
  if (event.kind === "text_delta" && event.delta) {
    reviewStreamText.value += event.delta;
    appendReviewActivity("text", t("agent.codeReviewActivityConclusion"), event.delta, {
      id: "review-text",
      append: true,
      state: "running",
    });
  }
  if (event.kind === "tool_started" && event.toolName) {
    reviewToolEvents.value = [
      ...reviewToolEvents.value.filter((item) => item.name !== event.toolName),
      { name: event.toolName, status: "running", message: event.message },
    ];
    appendReviewActivity("tool", t("agent.codeReviewActivityToolRunning"), event.message ?? t("agent.codeReviewExecuting"), {
      id: `tool-${event.toolName}`,
      state: "running",
    });
  }
  if (event.kind === "tool_finished" && event.toolName) {
    const existing = reviewToolEvents.value.find((item) => item.name === event.toolName);
    reviewToolEvents.value = existing
      ? reviewToolEvents.value.map((item) =>
          item.name === event.toolName ? { ...item, status: "done", message: event.message } : item,
        )
      : [...reviewToolEvents.value, { name: event.toolName, status: "done", message: event.message }];
    appendReviewActivity("tool", t("agent.codeReviewActivityToolDone"), event.message ?? t("agent.codeReviewCompleted"), {
      id: `tool-${event.toolName}`,
      state: "done",
    });
  }
  // scrollReviewStreamToBottom();
}

function stripGeneratedReviewSections(markdown: string) {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let skippedLevel: number | null = null;

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].replace(/[：:]\s*$/, "").trim().toLocaleLowerCase();
      const isGeneratedOverview = /^(commits?|changes?|变更全景|提交记录|文件变化)$/.test(title);
      if (skippedLevel !== null && level <= skippedLevel) skippedLevel = null;
      if (isGeneratedOverview) {
        skippedLevel = level;
        continue;
      }
    }
    if (skippedLevel === null) kept.push(line);
  }

  return kept.join("\n").replace(/^\s*---\s*\n+/, "").trim();
}

function reviewResultAttachment() {
  if (!result.value) return null;
  const reviewMarkdown = stripGeneratedReviewSections(result.value.reviewMarkdown);
  const commitsMarkdown = result.value.commits.length
    ? result.value.commits
        .map((commit) => `- \`${commit.shortHash}\` ${commit.subject} (${commit.author || t("agent.codeReviewUnknownAuthor")} · ${commit.date ? formatCommitDate(commit.date) : t("agent.codeReviewUnknownTime")})`)
        .join("\n")
    : `- ${t("agent.codeReviewNoVisibleCommits")}`;
  const changesMarkdown = result.value.changes.length
    ? result.value.changes
        .map((change) => `- \`${change.status}\` ${change.path}${change.binary ? ` (${t("agent.codeReviewBinaryFile")})` : ""}`)
        .join("\n")
    : `- ${t("agent.codeReviewNoFileChanges")}`;
  const textContent = [
    `# ${t("agent.codeReviewResultTitle")}`,
    "",
    t("agent.codeReviewProjectLine", {
      project: props.projectName,
      source: result.value.sourceBranch,
      target: result.value.targetBranch,
    }),
    "",
    `## ${t("agent.codeReviewCommits")}`,
    commitsMarkdown,
    "",
    `## ${t("agent.codeReviewChanges")}`,
    changesMarkdown,
    "",
    `## ${t("agent.codeReviewConclusion")}`,
    reviewMarkdown,
  ].join("\n");
  const serialized = JSON.stringify({
    sourceBranch: result.value.sourceBranch,
    targetBranch: result.value.targetBranch,
    commits: result.value.commits,
    changes: result.value.changes,
    reviewMarkdown,
  });
  return {
    id: `code-review-${reviewRunId.value}`,
    kind: "code-review" as const,
    name: `${t("agent.codeReviewTitle")} · ${result.value.sourceBranch} → ${result.value.targetBranch}.md`,
    mimeType: "text/markdown",
    data: btoa(unescape(encodeURIComponent(serialized))),
    textContent,
    size: new Blob([textContent]).size,
  } satisfies MessageAttachment;
}

const emit = defineEmits<{
  close: [];
  "add-to-main-chat": [payload: { attachment: import("@shared/agents/types").MessageAttachment; text: string }];
  "review-executing-changed": [executing: boolean];
}>();

function isCodeReviewCancelledError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /aborted|aborterror|已中止|已停止生成/i.test(message);
}

async function cancelCodeReview() {
  if (!reviewLoading.value || cancellingReview.value) return false;
  const projectId = reviewRunProjectId.value || props.projectId;
  const runId = reviewRunId.value;
  if (!projectId || !runId) return false;

  cancellingReview.value = true;
  try {
    await bridge.agent.cancelCodeReview(projectId, runId);
    reviewExecutionVersion += 1;
    reviewCancelled.value = true;
    reviewLoading.value = false;
    appendReviewActivity(
      "status",
      t("agent.codeReviewActivityStage"),
      t("agent.codeReviewCancelled"),
      { id: "review-status", state: "done" },
    );
    return true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    return false;
  } finally {
    cancellingReview.value = false;
  }
}

async function refreshCodeReviewData() {
  if (refreshLoading.value || cancellingReview.value) return;
  refreshLoading.value = true;
  const hadPreview = Boolean(preview.value);
  const wasScopeConfirmed = scopeConfirmed.value;
  if (reviewLoading.value && !(await cancelCodeReview())) {
    refreshLoading.value = false;
    return;
  }
  clearReviewSearchHighlights();
  resetRunState();
  scopeRequestVersion += 1;
  scope.value = null;
  scopeConfirmed.value = false;
  loadingBranches.value = false;
  scopeLoading.value = false;
  previewLoading.value = false;
  reviewLoading.value = false;
  closeBranchSelect();
  activeDiffPath.value = null;
  rulesDialogOpen.value = false;

  try {
    await Promise.all([loadBranches(), loadCodeReviewRules()]);
    await refreshCodeReviewScope();
    const refreshedScope = scope.value as AgentCodeReviewScope | null;
    if (!hadPreview || !refreshedScope?.allowed) return;

    if (refreshedScope.requiresConfirmation) {
      if (!wasScopeConfirmed) return;
      scopeConfirmed.value = true;
    }

    const executionVersion = reviewExecutionVersion;
    const projectId = props.projectId;
    const source = sourceBranch.value;
    const target = targetBranch.value;
    previewLoading.value = true;
    try {
      const nextPreview = await bridge.agent.getCodeReviewPreview(
        projectId,
        source,
        target,
        scopeConfirmed.value,
      );
      if (
        executionVersion === reviewExecutionVersion
        && projectId === props.projectId
        && source === sourceBranch.value
        && target === targetBranch.value
      ) {
        preview.value = nextPreview;
      }
    } catch (cause) {
      if (executionVersion === reviewExecutionVersion) {
        error.value = cause instanceof Error ? cause.message : String(cause);
      }
    } finally {
      if (executionVersion === reviewExecutionVersion) previewLoading.value = false;
    }
  } finally {
    refreshLoading.value = false;
  }
}

async function cancelAndResetForProjectSwitch() {
  const projectId = reviewRunProjectId.value || props.projectId;
  const runId = reviewRunId.value;
  // 预览阶段没有独立的后端取消通道，但仍然要让其 Promise 失效；
  // 阶段二则必须通知主进程终止当前代码审查模型请求。
  const shouldCancel = Boolean(
    projectId &&
    runId &&
    (previewLoading.value || reviewLoading.value),
  );

  // 先递增执行版本并清空界面状态，防止项目切换后旧项目的预览/流式事件回写。
  // 关闭弹窗本身仍然只隐藏界面；只有项目切换才走这里。
  clearReviewSearchHighlights();
  resetRunState();
  previewLoading.value = false;
  reviewLoading.value = false;
  loadingBranches.value = false;
  branches.value = { current: "", branches: [], localBranches: [] };
  sourceBranch.value = "";
  targetBranch.value = "";
  targetBranchTouched.value = false;
  rules.value = defaultReviewRules.value;
  selectedRuleId.value = "";
  ruleLibrary.value = [];
  openBranchSelect.value = null;
  branchSearch.value = { source: "", target: "" };
  rulesDialogOpen.value = false;
  activeDiffPath.value = null;
  // 不保留已结束运行的 runId，避免后续误取消旧任务。
  reviewRunId.value = "";
  reviewRunProjectId.value = "";

  if (!shouldCancel) return;
  try {
    await bridge.agent.cancelCodeReview(projectId, runId);
  } catch (cause) {
    // 项目切换清理不应被取消 IPC 的竞态阻塞；后端不存在该 run 时本身也是幂等的。
    console.warn("[CodeReviewModal] Failed to cancel code review:", cause);
  }
}

defineExpose({
  cancelAndResetForProjectSwitch,
});

function addResultToMainChat() {
  const attachment = reviewResultAttachment();
  if (!attachment || reviewAddedToChat.value) return;
  emit("add-to-main-chat", {
    attachment,
    text: t("agent.codeReviewAddPrompt"),
  });
  reviewAddedToChat.value = true;
  setTimeout(() => {
    reviewAddedToChat.value = false;
  }, 3000)
}

async function copyReviewMarkdown() {
  const markdown = result.value?.reviewMarkdown;
  if (!markdown || reviewCopied.value) return;
  try {
    await bridge.app.copyText(markdown);
    reviewCopied.value = true;
    window.setTimeout(() => {
      reviewCopied.value = false;
    }, 1800);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  }
}

function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? "");
      resolve(value.includes(",") ? value.split(",")[1] ?? "" : value);
    };
    reader.onerror = () => reject(reader.error ?? new Error(t("agent.codeReviewImageReadFailed")));
    reader.readAsDataURL(blob);
  });
}

function escapeSvgText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function markdownTextForImage(value: string) {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => alt
      ? t("agent.codeReviewImageAlt", { alt })
      : t("agent.codeReviewImagePlaceholder"))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1");
}

function visualTextWidth(value: string) {
  return Array.from(value).reduce(
    (width, character) => width + (/\s|[ -~]/.test(character) ? 0.55 : 1),
    0,
  );
}

function wrapImageText(value: string, maxWidth: number) {
  const text = markdownTextForImage(value).replace(/\t/g, "    ");
  if (!text) return [""];
  const lines: string[] = [];
  let current = "";
  for (const character of Array.from(text)) {
    if (current && visualTextWidth(current + character) > maxWidth) {
      lines.push(current);
      current = "";
    }
    current += character;
  }
  if (current) lines.push(current);
  return lines;
}

async function renderReviewImage() {
  if (!result.value) throw new Error(t("agent.codeReviewNoImageResult"));

  const reviewMarkdown = result.value.reviewMarkdown.trim();
  if (!reviewMarkdown) throw new Error(t("agent.codeReviewEmptyResult"));

  // 不再使用 foreignObject：Electron/WebKit 会在 SVG 中忽略被序列化的 HTML，
  // 最终得到只有背景的 PNG。这里直接生成 SVG 的原生 text/rect 节点，
  // 再由 Canvas 导出，避免跨文档 HTML 渲染和跨域资源导致的空白图。
  const reportWidth = 1200;
  const contentWidth = reportWidth - 120;
  const lines: Array<{ text: string; kind: "body" | "heading" | "code" | "blank"; level?: number }> = [];
  let inCodeBlock = false;

  for (const rawLine of reviewMarkdown.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (/^\s*```/.test(line)) {
      inCodeBlock = !inCodeBlock;
      lines.push({ text: "", kind: "blank" });
      continue;
    }
    if (inCodeBlock) {
      const wrapped = wrapImageText(line, 116);
      wrapped.forEach((text) => lines.push({ text, kind: "code" }));
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      lines.push({ text: "", kind: "blank" });
      continue;
    }
    if (!line.trim()) {
      lines.push({ text: "", kind: "blank" });
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      lines.push({
        text: markdownTextForImage(heading[2]),
        kind: "heading",
        level: heading[1].length,
      });
      continue;
    }
    const bullet = line.match(/^(\s*(?:[-*+]\s+|\d+[.)]\s+))(.*)$/);
    if (bullet) {
      const wrapped = wrapImageText(`${bullet[1]}${bullet[2]}`, 61);
      wrapped.forEach((text) => lines.push({ text, kind: "body" }));
      continue;
    }
    wrapImageText(line, 68).forEach((text) => lines.push({ text, kind: "body" }));
  }

  const lineHeight = 29;
  const headingHeight = 40;
  const codeHeight = 25;
  let reportHeight = 168;
  for (const line of lines) {
    reportHeight += line.kind === "heading"
      ? headingHeight
      : line.kind === "code" ? codeHeight : line.kind === "blank" ? 14 : lineHeight;
  }
  reportHeight += 42;
  if (reportHeight > 60000) throw new Error(t("agent.codeReviewImageTooLong"));

  let y = 188;
  const svgParts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${reportWidth}" height="${reportHeight}" viewBox="0 0 ${reportWidth} ${reportHeight}">`,
    `<rect width="100%" height="100%" fill="#fffdf9"/>`,
    `<text x="60" y="58" fill="#4d7d63" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="15" font-weight="900">${escapeSvgText(t("agent.codeReviewKicker"))}</text>`,
    `<text x="60" y="96" fill="#2f2a26" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="32" font-weight="900">${escapeSvgText(t("agent.codeReviewResultTitle"))}</text>`,
    `<text x="60" y="124" fill="#82786d" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif" font-size="15" font-weight="700">${escapeSvgText(`${props.projectName} · ${result.value.sourceBranch} → ${result.value.targetBranch}`)}</text>`,
    `<line x1="60" y1="148" x2="${reportWidth - 60}" y2="148" stroke="#e8dfd3" stroke-width="1"/>`,
  ];

  let previousKind: string | null = null;
  for (const line of lines) {
    if (line.kind === "blank") {
      y += 14;
      previousKind = line.kind;
      continue;
    }
    if (line.kind === "code" && previousKind !== "code") {
      svgParts.push(`<rect x="60" y="${y - 20}" width="${contentWidth}" height="${codeHeight}" rx="5" fill="#3d3935"/>`);
    } else if (line.kind === "code") {
      svgParts.push(`<rect x="60" y="${y - 20}" width="${contentWidth}" height="${codeHeight}" fill="#3d3935"/>`);
    }
    const isCode = line.kind === "code";
    const fontSize = isCode ? 15 : line.kind === "heading" ? Math.max(18, 27 - (line.level ?? 1) * 2) : 18;
    const fontWeight = line.kind === "heading" ? 900 : isCode ? 700 : 500;
    const color = isCode ? "#f3eee7" : line.kind === "heading" ? "#2f2a26" : "#4a433d";
    const x = isCode ? 78 : 60;
    svgParts.push(`<text x="${x}" y="${y}" fill="${color}" font-family="${isCode ? "ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace" : "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif"}" font-size="${fontSize}" font-weight="${fontWeight}">${escapeSvgText(line.text)}</text>`);
    y += isCode ? codeHeight : line.kind === "heading" ? headingHeight : lineHeight;
    previousKind = line.kind;
  }
  svgParts.push("</svg>");

  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error(t("agent.codeReviewImageRenderFailed")));
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgParts.join(""))}`;
  });

  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = reportWidth * scale;
  canvas.height = reportHeight * scale;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("agent.codeReviewImageUnsupported"));
  context.scale(scale, scale);
  context.drawImage(image, 0, 0);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error(t("agent.codeReviewImageEncodeFailed")));
    }, "image/png");
  });
}

async function generateReviewImage() {
  if (reviewImageGenerating.value || !result.value) return;
  reviewImageGenerating.value = true;
  reviewImageSaved.value = false;
  try {
    clearReviewSearchHighlights();
    const image = await renderReviewImage();
    const safeProjectName = (props.projectName || "code-review")
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const saved = await bridge.app.saveFile({
      name: `${safeProjectName || "code-review"}-CR-result.png`,
      mimeType: "image/png",
      data: await blobToBase64(image),
    });
    if (saved) {
      reviewImageSaved.value = true;
      window.setTimeout(() => {
        reviewImageSaved.value = false;
      }, 1800);
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    reviewImageGenerating.value = false;
  }
}

function openChangeDiff(change: AgentCodeReviewChange) {
  // 二进制文件明确不可预览；所有文本文件都允许打开，即使补丁为空（例如空文件新增/删除）。
  if (change.binary) return;
  activeDiffPath.value = change.path;
}

function closeChangeDiff() {
  activeDiffPath.value = null;
}

async function startCodeReview() {
  if (!canStartReview.value) return;
  resetRunState();
  const executionVersion = reviewExecutionVersion;
  const projectId = props.projectId;
  reviewRunProjectId.value = projectId;
  previewLoading.value = true;
  let nextPreview: AgentCodeReviewPreview;
  try {
    nextPreview = await bridge.agent.getCodeReviewPreview(
      projectId,
      sourceBranch.value,
      targetBranch.value,
      scopeConfirmed.value,
    );
    if (executionVersion !== reviewExecutionVersion) return;
    preview.value = nextPreview;
    if (nextPreview.changes.some((change) => change.conflict)) {
      window.alert(
        t("agent.codeReviewConflictAlert", {
          count: nextPreview.changes.filter((change) => change.conflict).length,
        }),
      );
      await revealFirstConflict();
    }
  } catch (cause) {
    if (executionVersion !== reviewExecutionVersion) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
    previewLoading.value = false;
    return;
  }
  if (executionVersion !== reviewExecutionVersion) return;
  previewLoading.value = false;
  reviewLoading.value = true;
  try {
    const nextResult = await bridge.agent.runCodeReview(projectId, {
      sourceBranch: sourceBranch.value,
      targetBranch: targetBranch.value,
      rules: rules.value,
      preparationId: nextPreview.preparationId,
      scopeConfirmed: scopeConfirmed.value,
      locale: reviewLocale.value,
      runId: reviewRunId.value,
    });
    if (executionVersion === reviewExecutionVersion) result.value = nextResult;
  } catch (cause) {
    if (executionVersion !== reviewExecutionVersion || isCodeReviewCancelledError(cause)) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (executionVersion === reviewExecutionVersion) reviewLoading.value = false;
  }
}

function close() {
  // if (isBusy.value) return;
  // 关闭主弹窗只隐藏界面，不清理本次 CR 的预览、结果和错误信息。
  // 这样用户再次打开时可以继续查看上一次审查内容；只有开始新的 CR 才会重置运行状态。
  openBranchSelect.value = null;
  activeDiffPath.value = null;
  rulesDialogOpen.value = false;
  emit("close");
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.open || event.key !== "Escape") return;
  event.preventDefault();
  if (openBranchSelect.value) {
    closeBranchSelect();
    return;
  }
  if (activeDiffPath.value) {
    closeChangeDiff();
    return;
  }
  if (rulesDialogOpen.value) {
    rulesDialogOpen.value = false;
    return;
  }
  close();
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      // 重新打开时保留上一次 CR 内容，同时刷新分支和规则库，
      // 确保设置页新增、修改或删除规则后，CR 弹窗中的 options 能立即同步。
      // resetRunState() 只允许由 startCodeReview() 调用。
      void loadCodeReviewRules();
      void loadBranches();
    }
  },
);

watch(defaultReviewRules, (nextRules) => {
  const selected = ruleLibrary.value.find((rule) => rule.id === selectedRuleId.value);
  if (!selectedRuleId.value || (selected && defaultRuleUsesBundledContent(selected))) {
    rules.value = nextRules;
  }
});

watch([sourceBranch, targetBranch], () => {
  if (!props.open || isBusy.value) return;
  void refreshCodeReviewScope();
});

let unsubscribeReviewProgress: (() => void) | undefined;

// 向上广播阶段二「AI 审查」的运行状态，供外层在审查期间禁用模块切换。
watch(isReviewExecuting, (executing) => {
  emit("review-executing-changed", executing);
}, { immediate: true });

onMounted(() => {
  unsubscribeReviewProgress = bridge.agent.onCodeReviewProgress(handleReviewProgress);
});

onBeforeUnmount(() => {
  unsubscribeReviewProgress?.();
  // 组件卸载后无法再反映审查状态，必须复位，避免外层模块被永久禁用。
  if (isReviewExecuting.value) emit("review-executing-changed", false);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="code-review-dialog-motion">
      <div
        v-if="open"
        class="code-review-backdrop"
        @keydown="handleKeydown"
        @mousedown="handleBackdropMouseDown"
      >
        <section
          class="code-review-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="code-review-title"
        >
          <header class="code-review-header">
            <div>
              <div class="code-review-kicker">{{ t("agent.codeReviewKicker") }}</div>
              <div class="code-review-title-row">
                <h2 id="code-review-title">{{ t("agent.codeReviewTitle") }}</h2>
                <button
                  type="button"
                  class="code-review-refresh-btn"
                  :class="{ loading: refreshLoading }"
                  :disabled="refreshLoading || cancellingReview"
                  :aria-label="t('agent.codeReviewRefresh')"
                  :title="t('agent.codeReviewRefresh')"
                  @click="refreshCodeReviewData"
                >
                  <svg viewBox="0 0 18 18" aria-hidden="true">
                    <path d="M14.8 5.2V2.9m0 0h-2.3m2.3 0-2.05 2.05A5.9 5.9 0 1 0 14.4 9" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  <span>{{ t("agent.codeReviewRefresh") }}</span>
                </button>
              </div>
              <p>{{ projectName }} · {{ t("agent.codeReviewProjectSummary") }}</p>
            </div>
            <button
              type="button"
              class="code-review-close"
              :aria-label="t('common.close')"
              @click="close"
            >
              ×
            </button>
          </header>

          <div class="code-review-controls">
            <template v-for="select in branchSelects" :key="select.kind">
              <label class="code-review-branch-field">
                <span>{{ t(select.labelKey) }}</span>
                <div
                  class="code-review-branch-select"
                  :class="{ open: openBranchSelect === select.kind }"
                >
                  <button
                    type="button"
                    class="code-review-branch-trigger"
                    :disabled="loadingBranches || isBusy"
                    :aria-expanded="openBranchSelect === select.kind"
                    :aria-label="t(select.labelKey)"
                    @click.stop="toggleBranchSelect(select.kind)"
                  >
                    <span
                      class="code-review-branch-value"
                      :class="{ placeholder: !branchValue(select.kind) }"
                    >
                      {{ branchValue(select.kind) ? branchLabel(branchValue(select.kind)) : t(select.placeholderKey) }}
                    </span>
                    <svg viewBox="0 0 20 20" aria-hidden="true" class="code-review-branch-chevron">
                      <path d="m6 8 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </button>
                  <Transition name="code-review-branch-menu">
                    <div
                      v-if="openBranchSelect === select.kind"
                      class="code-review-branch-menu"
                      @mousedown.stop
                    >
                      <div class="code-review-branch-search">
                        <span aria-hidden="true">⌕</span>
                        <input
                          :ref="(element) => setBranchSearchInputRef(select.kind, element)"
                          v-model="branchSearch[select.kind]"
                          type="search"
                          :placeholder="t('agent.codeReviewBranchSearch')"
                          autocomplete="off"
                          @keydown.esc.stop="closeBranchSelect"
                        />
                      </div>
                      <div class="code-review-branch-options">
                        <template v-for="group in filteredBranchGroups" :key="group.key">
                          <div v-if="group.branches.length" class="code-review-branch-group-label">
                            {{ group.label }}
                          </div>
                          <button
                            v-for="branch in group.branches"
                            :key="`${select.kind}-${group.key}-${branch}`"
                            :ref="(element) => setBranchOptionRef(select.kind, branch, element)"
                            type="button"
                            class="code-review-branch-option"
                            :class="{ active: branchValue(select.kind) === branch }"
                            @click.stop="selectBranch(select.kind, branch)"
                          >
                            <span>{{ branch }}</span>
                            <small>{{ group.key === 'remote' ? t('agent.codeReviewRemote') : t('agent.codeReviewLocal') }}</small>
                            <b v-if="branchValue(select.kind) === branch" aria-hidden="true">✓</b>
                          </button>
                        </template>
                        <div
                          v-if="!filteredBranchGroups.some((group) => group.branches.length)"
                          class="code-review-branch-empty"
                        >
                          {{ t("agent.codeReviewBranchNoMatch") }}
                        </div>
                      </div>
                    </div>
                  </Transition>
                </div>
              </label>
              <span
                v-if="select.kind === 'source'"
                class="code-review-branch-arrow"
                aria-hidden="true"
              >→</span>
            </template>
            <button
              type="button"
              class="code-review-rules-btn"
              :disabled="isBusy"
              @click="rulesDialogOpen = true"
            >
              {{ t('agent.codeReviewRules') }}
            </button>
            <div v-if="scope" class="code-review-scope-status" :class="`level-${scope.level}`">
              <span v-if="scopeLoading" class="code-review-scope-spinner" />
              <span v-else>
                {{ formatScopeSummary(scope) }}
                <small v-if="scope.reasonCodes.length"> · {{ scopeReasonText(scope) }}</small>
              </span>
              <label v-if="scope.requiresConfirmation && scope.allowed" class="code-review-scope-confirm">
                <input v-model="scopeConfirmed" type="checkbox" />
                {{ t("agent.codeReviewScopeConfirm") }}
              </label>
            </div>
            <button
              v-if="reviewLoading || cancellingReview"
              type="button"
              class="code-review-running-btn"
              disabled
            >
              <span class="code-review-spinner" aria-hidden="true" />
              {{ t("agent.codeReviewRunning") }}
            </button>
            <button
              v-if="reviewLoading || cancellingReview"
              type="button"
              class="code-review-cancel-btn"
              :disabled="cancellingReview"
              @click="cancelCodeReview"
            >
              <span class="code-review-stop-icon" aria-hidden="true" />
              {{ cancellingReview ? t("agent.codeReviewCancelling") : t("agent.codeReviewCancel") }}
            </button>
            <button
              v-else
              type="button"
              class="code-review-start-btn"
              :disabled="!canStartReview"
              @click="startCodeReview"
            >
              <span
                v-if="isBusy"
                class="code-review-spinner"
                aria-hidden="true"
              />
              {{
                previewLoading
                  ? t("agent.codeReviewLoadingDiff")
                  : t("agent.codeReviewStart")
              }}
            </button>
          </div>

          <div v-if="error" class="code-review-error">{{ error }}</div>

          <div class="code-review-stage-grid">
            <section class="code-review-diff-pane">
              <div class="code-review-pane-title">
                <span>{{ t("agent.codeReviewStageOverview") }}</span>
                <div class="code-review-overview-title-actions">
                  <div class="code-review-overview-search">
                    <svg viewBox="0 0 18 18" aria-hidden="true">
                      <circle cx="8" cy="8" r="4.8" fill="none" stroke="currentColor" stroke-width="1.5" />
                      <path d="m11.6 11.6 3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                    </svg>
                    <input
                      v-model="leftSearchQuery"
                      type="search"
                      :placeholder="t('agent.codeReviewOverviewSearch')"
                      :aria-label="t('agent.codeReviewOverviewSearch')"
                      :disabled="!preview"
                      @input="searchLeftOverview"
                      @keydown.enter.prevent="moveLeftSearchMatch(1)"
                      @keydown.esc.stop="clearLeftSearch"
                    />
                    <span v-if="leftSearchQuery.trim()" class="code-review-overview-search-count">
                      {{ leftSearchMatches.length ? `${leftSearchActiveIndex + 1}/${leftSearchMatches.length}` : t("agent.codeReviewNoResult") }}
                    </span>
                    <button
                      v-if="leftSearchMatches.length > 1"
                      type="button"
                      class="code-review-overview-search-nav"
                      :aria-label="t('agent.codeReviewPreviousMatch')"
                      @click="moveLeftSearchMatch(-1)"
                    >↑</button>
                    <button
                      v-if="leftSearchMatches.length > 1"
                      type="button"
                      class="code-review-overview-search-nav"
                      :aria-label="t('agent.codeReviewNextMatch')"
                      @click="moveLeftSearchMatch(1)"
                    >↓</button>
                  </div>
                  <em v-if="preview">{{ t("agent.codeReviewReportCounts", {
                    commits: preview.commits.length,
                    changes: preview.changes.length,
                  }) }}</em>
                </div>
              </div>
              <div
                v-if="previewLoading"
                class="code-review-empty-state running-state"
              >
                <span class="review-orbit" /><strong>{{ t("agent.codeReviewReadingBranches") }}</strong
                ><small>{{ t("agent.codeReviewReadingBranchesHint") }}</small>
              </div>
              <div v-else-if="!preview" class="code-review-empty-state">
                <strong>{{ t("agent.codeReviewWaitingStart") }}</strong
                ><small>{{ t("agent.codeReviewWaitingStartHint") }}</small>
              </div>
              <div
                v-else
                class="code-review-diff-content"
                :ref="setLeftSearchRootRef"
              >
                <div
                  v-if="conflictChanges.length"
                  class="code-review-conflict-notice"
                  role="alert"
                >
                  <span aria-hidden="true">!</span>
                  <div>
                    <strong>{{ t("agent.codeReviewConflictFound", { count: conflictChanges.length }) }}</strong>
                    <small>{{ t("agent.codeReviewConflictHint") }}</small>
                  </div>
                  <button type="button" @click="revealFirstConflict">{{ t("agent.codeReviewViewConflict") }}</button>
                </div>
                <div
                  class="code-review-data-tabs"
                  role="tablist"
                  :aria-label="t('agent.codeReviewOverview')"
                >
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="activeTab === 'commits'"
                    :class="{ active: activeTab === 'commits' }"
                    @click="activeTab = 'commits'"
                  >
                    {{ t("agent.codeReviewCommits") }} <span>{{ preview.commits.length }}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="activeTab === 'changes'"
                    :class="{ active: activeTab === 'changes' }"
                    @click="activeTab = 'changes'"
                  >
                    {{ t("agent.codeReviewChanges") }} <span>{{ preview.changes.length }}</span>
                  </button>
                </div>
                <div
                  v-if="activeTab === 'commits'"
                  class="code-review-tab-panel"
                >
                  <div
                    v-if="preview.commits.length"
                    class="code-review-commit-list"
                  >
                    <article
                      v-for="(commit, index) in preview.commits"
                      :key="commit.hash"
                      class="code-review-commit-card"
                      data-cr-left-search-item
                      data-cr-left-search-kind="commits"
                      :data-cr-left-search-index="index"
                    >
                      <code>{{ commit.shortHash }}</code>
                      <div>
                        <strong>{{ commit.subject }}</strong
                        ><small
                          >{{ commit.author || t("agent.codeReviewUnknownAuthor") }} ·
                          {{ formatCommitDate(commit.date) }}</small
                        >
                      </div>
                    </article>
                  </div>
                  <p v-else class="code-review-muted">
                    {{ t("agent.codeReviewNoCommits") }}
                  </p>
                </div>
                <div v-else class="code-review-tab-panel">
                  <div
                    v-if="preview.changes.length"
                    class="code-review-change-list"
                  >
                    <div
                      v-for="(change, index) in preview.changes"
                      :key="`${change.status}-${change.path}`"
                      :ref="(element) => setChangeRowRef(change.path, element)"
                      class="code-review-change-row"
                      data-cr-left-search-item
                      data-cr-left-search-kind="changes"
                      :data-cr-left-search-index="index"
                      :class="{
                        'is-diffable': !change.binary,
                        'is-conflict': change.conflict,
                      }"
                      :tabindex="change.conflict ? -1 : undefined"
                    >
                      <b
                        :class="`status-${change.status[0]?.toLowerCase() || 'm'}`"
                        >{{ change.status }}</b
                      >
                      <span
                        class="code-review-change-path"
                        :title="change.path"
                        >{{ change.path }}</span
                      >
                      <span v-if="change.conflict" class="code-review-conflict-label">! {{ t("agent.codeReviewConflict") }}</span>
                      <button
                        v-if="!change.binary"
                        type="button"
                        class="code-review-view-diff"
                        @click="openChangeDiff(change)"
                      >
                        {{ t("agent.codeReviewViewDiff") }}
                      </button>
                      <span v-else class="code-review-binary-label"
                        >{{ t("agent.codeReviewBinaryNoPreview") }}</span
                      >
                    </div>
                  </div>
                  <p v-else class="code-review-muted">
                    {{ t("agent.codeReviewNoChanges") }}
                  </p>
                </div>
              </div>
            </section>

            <section class="code-review-result-pane">
              <div class="code-review-pane-title">
                <span>{{ t("agent.codeReviewStageResult") }}</span>
                <div class="code-review-result-title-actions">
                  <div class="code-review-result-search">
                    <svg viewBox="0 0 18 18" aria-hidden="true">
                      <circle cx="8" cy="8" r="4.8" fill="none" stroke="currentColor" stroke-width="1.5" />
                      <path d="m11.6 11.6 3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                    </svg>
                    <input
                      ref="reviewSearchInputRef"
                      v-model="reviewSearchQuery"
                      type="search"
                      :placeholder="t('agent.codeReviewResultSearch')"
                      :aria-label="t('agent.codeReviewResultSearch')"
                      :disabled="reviewLoading || !result"
                      @input="searchReviewResult"
                      @keydown.enter.prevent="searchReviewResult"
                      @keydown.esc.stop="clearReviewSearch"
                    />
                    <span v-if="reviewSearchQuery.trim()" class="code-review-result-search-count">
                      {{ reviewSearchMatchCount ? `${reviewSearchActiveIndex + 1}/${reviewSearchMatchCount}` : t("agent.codeReviewNoResult") }}
                    </span>
                    <button
                      v-if="reviewSearchMatchCount > 1"
                      type="button"
                      class="code-review-result-search-nav"
                      :aria-label="t('agent.codeReviewPreviousMatch')"
                      @click="moveReviewSearchMatch(-1)"
                    >↑</button>
                    <button
                      v-if="reviewSearchMatchCount > 1"
                      type="button"
                      class="code-review-result-search-nav"
                      :aria-label="t('agent.codeReviewNextMatch')"
                      @click="moveReviewSearchMatch(1)"
                    >↓</button>
                  </div>
                  <em v-if="result">{{ t("agent.codeReviewCompleted") }}</em>
                </div>
              </div>
              <div class="code-review-result-pane-body">
                <div
                  v-if="reviewLoading"
                  class="code-review-live-review"
                  :ref="setReviewSearchRootRef"
                >
                <div class="code-review-live-mark compact">
                  <div class="code-review-live-mark-line">
                    <span class="review-orbit review-orbit-ai" />
                    <strong>{{ t("agent.codeReviewDeepReview") }}</strong>
                  </div>
                  <!-- <small>{{ reviewProgressMessage || "分析影响半径、架构与文件风险…" }}</small> -->
                </div>
                <div
                  class="code-review-live-activity"
                  aria-live="polite"
                >
                  <div v-if="!reviewActivity.length" class="code-review-stream-placeholder">
                    {{ t("agent.codeReviewWaitingEvents") }}
                  </div>
                  <article
                    v-for="activity in reviewActivity"
                    :key="activity.id"
                    class="code-review-activity-item"
                    :class="[`kind-${activity.kind}`, { done: activity.state === 'done' }]"
                  >
                    <div class="code-review-activity-marker" aria-hidden="true">
                      <span v-if="activity.kind === 'tool'">⌁</span>
                      <span v-else-if="activity.kind === 'reasoning'">✦</span>
                      <span v-else-if="activity.kind === 'text'">▤</span>
                      <span v-else>·</span>
                    </div>
                    <div class="code-review-activity-copy">
                      <div class="code-review-activity-head">
                        <strong>{{ activity.label }}</strong>
                        <span>{{ activity.state === 'done' ? t('agent.codeReviewCompleted') : t('agent.codeReviewRealtime') }}</span>
                      </div>
                      <pre v-if="activity.kind === 'reasoning'">{{ activity.content }}</pre>
                      <div
                        v-else-if="activity.kind === 'text'"
                        :ref="setReviewStreamContentRef"
                        class="code-review-stream-result-content"
                      >
                        <MessageContent :content="activity.content" />
                      </div>
                      <p v-else>{{ activity.content }}</p>
                    </div>
                  </article>
                </div>
                </div>
                <div
                  v-else-if="result"
                  :ref="setReviewSearchRootRef"
                  class="code-review-result-shell"
                >
                  <div class="code-review-result-content" :ref="setReviewResultContentRef">
                    <MessageContent :content="result.reviewMarkdown" />
                  </div>
                  <footer class="code-review-result-actions">
                  <span>{{ t("agent.codeReviewAttachHint") }}</span>
                  <div class="code-review-result-action-buttons">
                    <button
                      type="button"
                      class="code-review-result-action-secondary"
                      :disabled="reviewCopied"
                      @click="copyReviewMarkdown"
                    >
                      <svg viewBox="0 0 18 18" aria-hidden="true">
                        <rect x="6.2" y="5.2" width="8.3" height="9.3" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.45" />
                        <path d="M11.8 5.2V3.8c0-.72-.58-1.3-1.3-1.3H4.5c-.72 0-1.3.58-1.3 1.3v8.25c0 .72.58 1.3 1.3 1.3h1.7" fill="none" stroke="currentColor" stroke-width="1.45" />
                      </svg>
                      {{ reviewCopied ? t("agent.codeReviewCopied") : t("agent.codeReviewCopy") }}
                    </button>
                    <button
                      type="button"
                      class="code-review-result-action-secondary"
                      :disabled="reviewImageGenerating"
                      @click="generateReviewImage"
                    >
                      <svg viewBox="0 0 18 18" aria-hidden="true">
                        <rect x="2.4" y="2.7" width="13.2" height="12.6" rx="1.7" fill="none" stroke="currentColor" stroke-width="1.45" />
                        <circle cx="6.3" cy="6.6" r="1.25" fill="none" stroke="currentColor" stroke-width="1.35" />
                        <path d="m3.8 13 3.45-3.35 2.35 2.15 1.6-1.5 2.95 2.7" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                      {{ reviewImageGenerating ? t("agent.codeReviewImageGenerating") : reviewImageSaved ? t("agent.codeReviewImageSaved") : t("agent.codeReviewGenerateImage") }}
                    </button>
                    <button type="button" :disabled="reviewAddedToChat" @click="addResultToMainChat">
                      <svg viewBox="0 0 18 18" aria-hidden="true">
                        <path d="M9 3v12M3 9h12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
                      </svg>
                      {{ reviewAddedToChat ? t("agent.codeReviewAdded") : t("agent.codeReviewAddToChat") }}
                    </button>
                  </div>
                </footer>
              </div>
              <div v-else class="code-review-empty-state">
                <strong>{{ t("agent.codeReviewWaitingResult") }}</strong
                ><small
                  >{{ t("agent.codeReviewWaitingResultHint") }}</small
                >
              </div>
              </div>
            </section>
          </div>
        </section>

        <Transition name="code-review-diff-motion">
          <div
            v-if="activeDiffChange"
            class="code-review-diff-layer"
            @mousedown.self="closeChangeDiff"
          >
            <section
              class="code-review-file-diff-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="code-review-file-diff-title"
            >
              <header class="code-review-file-diff-header">
                <div>
                  <div class="code-review-kicker">{{ t("agent.codeReviewFileDiffKicker") }}</div>
                  <h2 id="code-review-file-diff-title">{{ activeDiffChange.path }}</h2>
                  <p>{{ activeDiffChange.status }} · {{ t("agent.codeReviewDiffSummary") }}</p>
                </div>
                <button type="button" class="code-review-close" :aria-label="t('agent.codeReviewCloseDiff')" @click="closeChangeDiff">×</button>
              </header>
              <div class="code-review-file-diff-body">
                <DiffView
                  :patch="activeDiffChange.patch || ''"
                  :file-path="activeDiffChange.path"
                  :root-path="rootPath"
                  :show-header="true"
                  :max-height="9999"
                />
              </div>
            </section>
          </div>
        </Transition>

        <Transition name="code-review-rules-motion">
          <div
            v-if="rulesDialogOpen"
            class="code-review-rules-layer"
            @mousedown.self="rulesDialogOpen = false"
          >
            <section
              class="code-review-rules-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="cr-rules-title"
            >
              <header class="code-review-rules-header">
                <div>
                  <div class="code-review-kicker">{{ t("agent.codeReviewRulesKicker") }}</div>
                  <h2 id="cr-rules-title">{{ t("agent.codeReviewRulesTitle") }}</h2>
                  <p>{{ t("agent.codeReviewRulesDescription") }}</p>
                </div>
                <button
                  type="button"
                  class="code-review-close"
                  :aria-label="t('common.close')"
                  @click="rulesDialogOpen = false"
                >
                  ×
                </button>
              </header>
              <div class="code-review-rules-grid">
                <div class="code-review-markdown-source">
                  <div class="code-review-subtitle-row">
                    <div class="code-review-subtitle">{{ t("agent.codeReviewRulesSource") }}</div>
                    <select
                      v-if="ruleLibrary.length"
                      v-model="selectedRuleId"
                      class="code-review-rule-select"
                      :aria-label="t('agent.codeReviewRulesSelect')"
                      @change="selectCodeReviewRule(selectedRuleId)"
                    >
                      <option v-for="rule in ruleLibrary" :key="rule.id" :value="rule.id">
                        {{ rule.id === DEFAULT_CR_RULE_ID ? t("agent.codeReviewRuleDefaultName") : rule.name }}
                      </option>
                    </select>
                  </div>
                  <textarea v-model="rules" spellcheck="false" />
                </div>
                <div class="code-review-markdown-preview">
                  <div class="code-review-subtitle">{{ t("agent.codeReviewRulesPreview") }}</div>
                  <div class="code-review-preview-scroll">
                    <MessageContent :content="rules" />
                  </div>
                </div>
              </div>
              <footer class="code-review-rules-actions">
                <button type="button" @click="rulesDialogOpen = false">
                  {{ t("agent.codeReviewRulesDone") }}
                </button>
              </footer>
            </section>
          </div>
        </Transition>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.code-review-backdrop,
.code-review-rules-layer {
  position: fixed;
  inset: 0;
  z-index: 3700;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(31, 27, 23, 0.34);
  backdrop-filter: blur(7px);
}
.code-review-rules-layer {
  z-index: 3800;
  background: rgba(31, 27, 23, 0.22);
}
.code-review-dialog {
  display: flex;
  flex-direction: column;
  width: min(120rem, calc(100vw - 6rem));
  height: min(86vh, 90rem);
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 18px;
  background: #fffdf9;
  box-shadow: 0 28px 90px rgba(56, 44, 32, 0.3);
  color: var(--text);
}
.code-review-header,
.code-review-rules-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.15rem 1.4rem 1rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.18);
}
.code-review-kicker {
  color: #4d7d63;
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.14em;
}
.code-review-header h2,
.code-review-rules-header h2 {
  margin: 0.15rem 0 0;
  font-size: 21.5px;
  font-weight: 850;
}
.code-review-title-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}
.code-review-refresh-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  height: 1.8rem;
  padding: 0 0.58rem;
  border: 1px solid rgba(77, 125, 99, 0.3);
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  font-size: 11px;
  font-weight: 850;
  box-shadow: none;
}
.code-review-refresh-btn svg {
  width: 0.95rem;
  height: 0.95rem;
}
.code-review-refresh-btn:hover:not(:disabled) {
  border-color: rgba(77, 125, 99, 0.52);
  background: rgba(77, 125, 99, 0.15);
  transform: translateY(-1px);
}
.code-review-refresh-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.code-review-refresh-btn.loading svg {
  animation: code-review-spin 0.75s linear infinite;
}
.code-review-header p,
.code-review-rules-header p {
  margin: 0.25rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 650;
}
.code-review-close {
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 50%;
  background: #fff;
  color: var(--text-muted);
  font-size: 21.5px;
  line-height: 1;
  box-shadow: none;
}
.code-review-close:hover:not(:disabled) {
  background: var(--primary-light);
  color: var(--text);
  transform: none;
}
.code-review-controls {
  display: flex;
  align-items: flex-end;
  gap: 0.65rem;
  padding: 0.95rem 1.4rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.14);
  background: rgba(250, 246, 239, 0.72);
}
.code-review-branch-field {
  display: flex;
  flex: 1 1 13rem;
  flex-direction: column;
  gap: 0.28rem;
  min-width: 0;
  max-width: 26rem;
}
.code-review-branch-field span {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}
.code-review-branch-select {
  position: relative;
  min-width: 0;
}
.code-review-branch-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  width: 100%;
  height: 2.5rem;
  padding: 0 0.78rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 0.7rem;
  background: linear-gradient(135deg, #fff 0%, #fffaf3 100%);
  color: var(--text);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 750;
  text-align: left;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.9),
    0 0.15rem 0.45rem rgba(128, 102, 73, 0.06);
  transition: border-color 160ms ease, box-shadow 160ms ease, background 160ms ease;
}
.code-review-branch-trigger:hover:not(:disabled),
.code-review-branch-select.open .code-review-branch-trigger {
  border-color: rgba(77, 125, 99, 0.58);
  background: #fff;
  box-shadow: 0 0 0 3px rgba(77, 125, 99, 0.1);
}
.code-review-branch-trigger:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}
.code-review-branch-value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-branch-value.placeholder {
  color: var(--text-muted);
  font-weight: 650;
}
.code-review-branch-chevron {
  width: 1rem;
  height: 1rem;
  flex: 0 0 auto;
  color: var(--text-muted);
  transition: transform 160ms ease;
}
.code-review-branch-select.open .code-review-branch-chevron {
  transform: rotate(180deg);
  color: #4d7d63;
}
.code-review-branch-menu {
  position: absolute;
  top: calc(100% + 0.42rem);
  left: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  width: max(100%, 19rem);
  max-width: min(31rem, calc(100vw - 3rem));
  max-height: min(25rem, 45vh);
  overflow: hidden;
  padding: 0.42rem;
  border: 1px solid rgba(184, 149, 106, 0.25);
  border-radius: 0.85rem;
  background: rgba(255, 254, 251, 0.98);
  box-shadow: 0 1rem 2.6rem rgba(66, 56, 45, 0.2);
  backdrop-filter: blur(14px);
}
.code-review-branch-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex: 0 0 auto;
  margin-bottom: 0.35rem;
  padding: 0.52rem 0.65rem;
  border: 1px solid rgba(77, 125, 99, 0.2);
  border-radius: 0.65rem;
  background: rgba(77, 125, 99, 0.06);
}
.code-review-branch-search > span {
  color: #4d7d63;
  font-size: 16px;
  font-weight: 900;
}
.code-review-branch-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 650;
}
.code-review-branch-search input::placeholder {
  color: var(--text-muted);
}
.code-review-branch-options {
  min-height: 0;
  overflow: auto;
  padding-right: 0.12rem;
}
.code-review-branch-group-label {
  padding: 0.48rem 0.62rem 0.22rem;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 850;
  letter-spacing: 0.04em;
}
.code-review-branch-option {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
  min-height: 2.05rem;
  padding: 0.32rem 0.62rem;
  border: 0;
  border-radius: 0.52rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  text-align: left;
  box-shadow: none;
}
.code-review-branch-option > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-branch-option small {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 750;
}
.code-review-branch-option b {
  margin-left: auto;
  color: #4d7d63;
  font-size: 13px;
}
.code-review-branch-option:hover,
.code-review-branch-option.active {
  background: rgba(77, 125, 99, 0.1);
  color: #315d49;
}
.code-review-branch-empty {
  padding: 1rem 0.65rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  text-align: center;
}
.code-review-branch-menu-enter-active,
.code-review-branch-menu-leave-active {
  transition: opacity 140ms ease, transform 140ms ease;
}
.code-review-branch-menu-enter-from,
.code-review-branch-menu-leave-to {
  opacity: 0;
  transform: translateY(-0.3rem);
}
.code-review-branch-arrow {
  padding-bottom: 0.58rem;
  color: #4d7d63;
  font-size: 19px;
  font-weight: 900;
}
.code-review-rules-btn,
.code-review-start-btn {
  height: 2.35rem;
  padding: 0 1rem;
  border-radius: 8px;
  font-size: var(--text-sm);
  font-weight: 850;
  white-space: nowrap;
}
.code-review-rules-btn {
  border: 1px solid rgba(77, 125, 99, 0.3);
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  box-shadow: none;
}
.code-review-start-btn {
  border: 1px solid #3f6f59;
  background: #4d7d63;
  color: #fff;
  box-shadow: 0 5px 14px rgba(63, 111, 89, 0.2);
}
.code-review-running-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.42rem;
  height: 2.35rem;
  padding: 0 0.95rem;
  border: 1px solid rgba(77, 125, 99, 0.38);
  border-radius: 8px;
  background: #9ab5a6;
  color: #fff;
  font-size: var(--text-sm);
  font-weight: 850;
  white-space: nowrap;
  box-shadow: 0 5px 14px rgba(63, 111, 89, 0.14);
  cursor: default;
}
.code-review-cancel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.42rem;
  height: 2.35rem;
  padding: 0 0.95rem;
  border: 1px solid rgba(190, 80, 70, 0.42);
  border-radius: 8px;
  background: rgba(190, 80, 70, 0.1);
  color: #a33f38;
  font-size: var(--text-sm);
  font-weight: 850;
  white-space: nowrap;
  box-shadow: none;
}
.code-review-cancel-btn:hover:not(:disabled) {
  border-color: rgba(190, 80, 70, 0.64);
  background: rgba(190, 80, 70, 0.17);
  transform: translateY(-1px);
}
.code-review-cancel-btn:disabled {
  cursor: not-allowed;
  opacity: 0.62;
}
.code-review-stop-icon {
  width: 0.65rem;
  height: 0.65rem;
  border-radius: 2px;
  background: currentColor;
}
.code-review-rules-btn:hover:not(:disabled),
.code-review-start-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}
.code-review-start-btn:hover:not(:disabled) {
  color: #ffffffcc;
}
.code-review-start-btn:disabled,
.code-review-rules-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.code-review-scope-status {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  min-width: 0;
  max-width: min(34rem, 38vw);
  min-height: 2.35rem;
  padding: 0.42rem 0.68rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 0.72rem;
  background: rgba(255, 255, 255, 0.82);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 800;
  line-height: 1.4;
}
.code-review-scope-status > span:not(.code-review-scope-spinner) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-scope-status small {
  color: inherit;
  font-size: 10px;
  font-weight: 750;
}
.code-review-scope-status.level-safe {
  border-color: rgba(77, 125, 99, 0.25);
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
}
.code-review-scope-status.level-confirm {
  border-color: rgba(184, 149, 106, 0.35);
  background: rgba(184, 149, 106, 0.1);
  color: #8a6845;
}
.code-review-scope-status.level-blocked {
  border-color: rgba(190, 80, 70, 0.3);
  background: rgba(190, 80, 70, 0.08);
  color: #a33f38;
}
.code-review-scope-confirm {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  flex: 0 0 auto;
  color: #8a6845;
  white-space: nowrap;
}
.code-review-scope-confirm input {
  accent-color: #4d7d63;
}
.code-review-scope-spinner {
  display: inline-block;
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  border: 2px solid rgba(184, 149, 106, 0.2);
  border-top-color: #4d7d63;
  border-radius: 50%;
  animation: code-review-spin 0.75s linear infinite;
}

.code-review-error {
  margin: 0.7rem 1.4rem 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid rgba(190, 80, 70, 0.25);
  border-radius: 8px;
  background: rgba(190, 80, 70, 0.07);
  color: #a33f38;
  font-size: var(--text-xs);
  font-weight: 700;
  white-space: pre-wrap;
}
.code-review-stage-grid {
  display: grid;
  grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.05fr);
  gap: 0.9rem;
  min-height: 0;
  flex: 1;
  padding: 1rem 1.4rem 1.4rem;
}
.code-review-diff-pane,
.code-review-result-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.72);
}
.code-review-result-pane {
  border-color: rgba(77, 125, 99, 0.24);
}
.code-review-pane-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.75rem 0.9rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.14);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 850;
}
.code-review-pane-title em {
  color: #4d7d63;
  font-size: 11px;
  font-style: normal;
  font-weight: 800;
}
.code-review-result-title-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.35rem;
  min-width: 0;
}
.code-review-result-search {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-width: min(15rem, 42%);
  height: 1.9rem;
  padding: 0 0.45rem 0 0.55rem;
  border: 1px solid rgba(77, 125, 99, 0.28);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow: inset 0 1px 2px rgba(56, 44, 32, 0.04);
}
.code-review-result-search > svg {
  width: 0.9rem;
  height: 0.9rem;
  flex: 0 0 auto;
  color: #4d7d63;
}
.code-review-result-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 11px;
  font-weight: 700;
}
.code-review-result-search input::placeholder {
  color: var(--text-faint);
}
.code-review-result-search input:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.code-review-result-search input::-webkit-search-cancel-button {
  cursor: pointer;
}
.code-review-result-search-count {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 800;
  white-space: nowrap;
}
.code-review-result-search-nav,
.code-review-result-search-toggle {
  display: inline-grid;
  flex: 0 0 auto;
  width: 1.8rem;
  height: 1.8rem;
  place-items: center;
  padding: 0;
  border: 1px solid rgba(77, 125, 99, 0.2);
  border-radius: 50%;
  background: rgba(77, 125, 99, 0.06);
  color: #3f6f59;
  font-size: 13.5px;
  font-weight: 900;
  line-height: 1;
  box-shadow: none;
}
.code-review-result-search-toggle svg {
  width: 0.95rem;
  height: 0.95rem;
}
.code-review-result-search-nav:hover,
.code-review-result-search-toggle:hover:not(:disabled),
.code-review-result-search-toggle.active {
  background: rgba(77, 125, 99, 0.14);
  border-color: rgba(77, 125, 99, 0.42);
  transform: none;
}
.code-review-result-search-toggle:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.code-review-overview-title-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.45rem;
  min-width: 0;
}
.code-review-overview-search {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  width: min(15rem, 31vw);
  min-width: 8rem;
  height: 1.9rem;
  padding: 0 0.45rem 0 0.55rem;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow: inset 0 1px 2px rgba(56, 44, 32, 0.04);
}
.code-review-overview-search > svg {
  width: 0.9rem;
  height: 0.9rem;
  flex: 0 0 auto;
  color: #b8956a;
}
.code-review-overview-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 11px;
  font-weight: 700;
}
.code-review-overview-search input::placeholder {
  color: var(--text-faint);
}
.code-review-overview-search input:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.code-review-overview-search-count {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 800;
  white-space: nowrap;
}
.code-review-overview-search-nav {
  display: inline-grid;
  flex: 0 0 auto;
  width: 1.45rem;
  height: 1.45rem;
  place-items: center;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 50%;
  background: rgba(184, 149, 106, 0.07);
  color: #9a754d;
  font-size: 11.5px;
  font-weight: 900;
  line-height: 1;
  box-shadow: none;
}
.code-review-overview-search-nav:hover {
  background: rgba(184, 149, 106, 0.15);
  transform: none;
}
.code-review-commit-card.is-search-match,
.code-review-change-row.is-search-match {
  border-color: rgba(245, 158, 11, 0.78);
  background: rgba(245, 158, 11, 0.13);
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.16);
}
.code-review-result-pane-body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.code-review-result-pane-body > .code-review-empty-state {
  flex: 1;
}
.code-review-result-pane-body mark[data-cr-search-highlight] {
  padding: 0 0.08em;
  border-radius: 0.2em;
  background: rgba(246, 197, 76, 0.5);
  color: inherit;
  box-shadow: 0 0 0 1px rgba(196, 143, 25, 0.12);
}
.code-review-result-pane-body mark[data-cr-search-highlight].is-active {
  background: #f59e0b;
  color: #2d2113;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.3);
}
.code-review-empty-state {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  padding: 2rem;
  color: var(--text-muted);
  text-align: center;
}
.code-review-empty-state strong {
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.code-review-empty-state small {
  max-width: 20rem;
  font-size: var(--text-xs);
  line-height: 1.5;
}
.review-orbit {
  width: 3rem;
  height: 3rem;
  margin-bottom: 0.4rem;
  border: 3px solid rgba(184, 149, 106, 0.18);
  border-top-color: #b8956a;
  border-right-color: #4d7d63;
  border-radius: 50%;
  animation: code-review-spin 0.9s linear infinite;
}
.review-orbit-ai {
  border-top-color: #4d7d63;
  border-right-color: #67a5d4;
  box-shadow: 0 0 20px rgba(77, 125, 99, 0.18);
}
.code-review-spinner {
  display: inline-block;
  width: 0.8rem;
  height: 0.8rem;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: code-review-spin 0.75s linear infinite;
}
.code-review-spinner.dark {
  border-color: rgba(77, 125, 99, 0.2);
  border-top-color: #4d7d63;
}
@keyframes code-review-spin {
  to {
    transform: rotate(360deg);
  }
}
.code-review-diff-content,
.code-review-result-content {
  min-height: 0;
  flex: 1;
  padding: 0.85rem;
}
.code-review-diff-content {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.code-review-result-content {
  overflow: auto;
}
.code-review-result-shell {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
.code-review-result-shell .code-review-result-content {
  flex: 1;
}
.code-review-live-review {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.7rem;
  overflow: hidden;
  padding: 0.7rem;
}
.code-review-live-mark {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.3rem;
  flex: 0 0 auto;
  padding: 0.5rem 0.65rem 0.65rem;
  border: 1px solid rgba(77, 125, 99, 0.14);
  border-radius: 12px;
  background: rgba(255, 253, 249, 0.94);
  box-shadow: 0 6px 16px rgba(77, 125, 99, 0.06);
  text-align: center;
  backdrop-filter: blur(10px);
}
.code-review-live-mark.compact {
  align-items: stretch;
  text-align: left;
}
.code-review-live-mark-line {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.65rem;
}
.code-review-live-mark .review-orbit {
  width: 1.35rem;
  height: 1.35rem;
  margin: 0;
}
.code-review-live-mark strong {
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.code-review-live-mark small {
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.code-review-live-activity {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.55rem;
  overflow: auto;
  padding: 0.15rem 0.1rem 1rem;
  scroll-behavior: smooth;
}
.code-review-activity-item {
  display: grid;
  grid-template-columns: 1.65rem minmax(0, 1fr);
  gap: 0.55rem;
  min-width: 0;
  padding: 0.62rem 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.15);
  border-radius: 11px;
  background: rgba(250, 246, 239, 0.6);
  animation: code-review-activity-in 0.22s ease-out;
}
.code-review-activity-item.kind-tool {
  border-color: rgba(77, 125, 99, 0.2);
  background: rgba(77, 125, 99, 0.055);
}
.code-review-activity-item.kind-reasoning {
  background: rgba(103, 165, 212, 0.055);
}
.code-review-activity-item.kind-text {
  background: rgba(255, 255, 255, 0.84);
}
.code-review-activity-marker {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.45rem;
  height: 1.45rem;
  border: 1px solid rgba(77, 125, 99, 0.2);
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.8);
  color: #4d7d63;
  font-size: 13px;
  font-weight: 900;
}
.code-review-activity-copy {
  min-width: 0;
}
.code-review-activity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
}
.code-review-activity-head strong {
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 900;
}
.code-review-activity-head span {
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 800;
}
.code-review-activity-copy p {
  margin: 0;
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.5;
  word-break: break-word;
}
.code-review-activity-copy pre {
  max-height: 13rem;
  margin: 0;
  overflow: auto;
  color: var(--text-muted);
  font: 11px/1.5 var(--font-mono, ui-monospace, monospace);
  white-space: pre-wrap;
  word-break: break-word;
}
.code-review-activity-copy :deep(.markdown-body) {
  max-height: 18rem;
  overflow: auto;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.55;
}
.code-review-activity-item.done .code-review-activity-marker {
  border-color: rgba(77, 125, 99, 0.3);
  background: rgba(77, 125, 99, 0.1);
}
@keyframes code-review-activity-in {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}
.code-review-stream-placeholder {
  display: grid;
  min-height: 7rem;
  place-items: center;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
}
.live-pulse-dot {
  display: inline-block;
  width: 0.45rem;
  height: 0.45rem;
  margin-right: 0.35rem;
  border-radius: 50%;
  background: #4d7d63;
  box-shadow: 0 0 0 4px rgba(77, 125, 99, 0.12);
  animation: code-review-live-pulse 1.1s ease-in-out infinite;
}
@keyframes code-review-live-pulse {
  50% { opacity: 0.35; transform: scale(0.72); }
}
.code-review-tool-events {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.65rem;
  border: 1px solid rgba(77, 125, 99, 0.16);
  border-radius: 10px;
  background: rgba(77, 125, 99, 0.045);
}
.code-review-tool-event {
  display: grid;
  grid-template-columns: 1.1rem auto minmax(0, 1fr);
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
  color: var(--text-muted);
  font-size: 11px;
}
.code-review-tool-event code {
  color: #3f6f59;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-weight: 800;
}
.code-review-tool-event small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-tool-status {
  color: #b8956a;
  font-size: 16px;
  font-weight: 900;
}
.code-review-tool-status.done {
  color: #4d7d63;
}
.code-review-stream-section {
  min-height: 0;
  padding: 0.7rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 10px;
  background: rgba(250, 246, 239, 0.55);
}
.code-review-stream-label {
  margin-bottom: 0.4rem;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 850;
}
.code-review-stream-section pre {
  max-height: 12rem;
  margin: 0;
  overflow: auto;
  color: var(--text-muted);
  font: 11.5px/1.5 var(--font-mono, ui-monospace, monospace);
  white-space: pre-wrap;
}
.review-stream-output :deep(.markdown-body) {
  font-size: var(--text-sm);
}
.code-review-result-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  flex: 0 0 auto;
  margin: 0 0.85rem 0.85rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid rgba(77, 125, 99, 0.16);
  border-radius: 10px;
  background: rgba(77, 125, 99, 0.055);
}
.code-review-result-actions > span {
  min-width: 0;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 750;
}
.code-review-result-action-buttons {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.42rem;
  flex: 0 0 auto;
  min-width: 0;
}
.code-review-result-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  flex: 0 0 auto;
  height: 2.1rem;
  padding: 0 0.8rem;
  border: 1px solid rgba(77, 125, 99, 0.3);
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  font-size: var(--text-xs);
  font-weight: 850;
}
.code-review-result-actions button svg {
  width: 0.9rem;
  height: 0.9rem;
}
.code-review-result-actions button:disabled {
  cursor: default;
  opacity: 0.65;
}
.code-review-result-actions .code-review-result-action-secondary {
  border-color: rgba(184, 149, 106, 0.3);
  background: rgba(184, 149, 106, 0.08);
  color: #8a6845;
}
.code-review-result-actions .code-review-result-action-secondary:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.48);
  background: rgba(184, 149, 106, 0.15);
  color: #6f5135;
  transform: translateY(-1px);
}
.code-review-conflict-notice {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex: 0 0 auto;
  margin-bottom: 0.7rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid rgba(190, 80, 70, 0.35);
  border-radius: 9px;
  background: rgba(190, 80, 70, 0.08);
  color: #a33f38;
}
.code-review-conflict-notice > span {
  display: inline-grid;
  width: 1.35rem;
  height: 1.35rem;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 50%;
  background: #e0524d;
  color: #fff;
  font-size: 14.5px;
  font-weight: 900;
}
.code-review-conflict-notice > div {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.12rem;
}
.code-review-conflict-notice strong {
  font-size: var(--text-xs);
  font-weight: 900;
}
.code-review-conflict-notice small {
  color: #a33f38;
  font-size: 11px;
  font-weight: 700;
}
.code-review-conflict-notice button {
  flex: 0 0 auto;
  height: 1.8rem;
  padding: 0 0.6rem;
  border: 1px solid rgba(190, 80, 70, 0.35);
  border-radius: 6px;
  background: rgba(190, 80, 70, 0.1);
  color: #a33f38;
  font-size: 11px;
  font-weight: 850;
  box-shadow: none;
}
.code-review-conflict-notice button:hover {
  background: rgba(190, 80, 70, 0.18);
  transform: none;
}

.code-review-data-tabs {
  display: flex;
  flex: 0 0 auto;
  gap: 0.35rem;
  margin: -0.1rem -0.1rem 0.75rem;
  padding-bottom: 0.5rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}
.code-review-data-tabs button {
  height: 2rem;
  padding: 0 0.65rem;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 850;
  box-shadow: none;
}
.code-review-data-tabs button:hover,
.code-review-data-tabs button.active {
  border-bottom-color: #4d7d63;
  color: #3f6f59;
  background: rgba(77, 125, 99, 0.06);
  transform: none;
}
.code-review-data-tabs span {
  display: inline-grid;
  min-width: 1.2rem;
  height: 1.2rem;
  margin-left: 0.2rem;
  place-items: center;
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.1);
  font-size: 10.5px;
}
.code-review-tab-panel {
  min-height: 0;
  flex: 1;
  overflow: auto;
}
.code-review-change-path {
  flex: 1;
  min-width: 0;
}
.code-review-view-diff {
  flex-shrink: 0;
  height: 1.7rem;
  padding: 0 0.55rem;
  border: 1px solid rgba(77, 125, 99, 0.26);
  border-radius: 6px;
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  font-size: 11px;
  font-weight: 850;
  box-shadow: none;
}
.code-review-view-diff:hover {
  background: rgba(77, 125, 99, 0.15);
  transform: none;
}
.code-review-binary-label {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 700;
}
.code-review-list-block + .code-review-list-block {
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.24);
}
.code-review-list-block h3 {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin: 0 0 0.55rem;
  color: var(--text);
  font-size: var(--text-sm);
}
.code-review-list-block h3 span {
  display: inline-grid;
  min-width: 1.25rem;
  height: 1.25rem;
  place-items: center;
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.1);
  color: #3f6f59;
  font-size: 11px;
}
.code-review-commit-list,
.code-review-change-list {
  display: flex;
  flex-direction: column;
  gap: 0.38rem;
}
.code-review-commit-card {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.55rem;
  padding: 0.55rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 9px;
  background: rgba(250, 246, 239, 0.66);
}
.code-review-commit-card code {
  align-self: start;
  padding: 0.15rem 0.3rem;
  border-radius: 4px;
  background: rgba(77, 125, 99, 0.1);
  color: #3f6f59;
  font-size: 11px;
  font-weight: 850;
}
.code-review-commit-card strong {
  display: block;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.4;
}
.code-review-commit-card small {
  display: block;
  margin-top: 0.2rem;
  color: var(--text-faint);
  font-size: 11px;
}
.code-review-change-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.4rem 0.5rem;
  border-radius: 7px;
  background: rgba(250, 246, 239, 0.62);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
}
.code-review-change-row span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-change-row b {
  display: inline-grid;
  flex-shrink: 0;
  width: 1.45rem;
  height: 1.2rem;
  place-items: center;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.16);
  color: #9a754d;
  font-size: 10.5px;
}
.code-review-change-row b.status-a {
  background: rgba(77, 125, 99, 0.13);
  color: #3f6f59;
}
.code-review-change-row b.status-d {
  background: rgba(190, 80, 70, 0.12);
  color: #a33f38;
}
.code-review-change-row.is-conflict {
  border: 1px solid rgba(224, 82, 77, 0.72);
  background: rgba(224, 82, 77, 0.1);
  box-shadow: 0 0 0 2px rgba(224, 82, 77, 0.13);
  color: #8f2f2b;
}
.code-review-change-row.is-conflict b {
  background: #e0524d;
  color: #fff;
}
.code-review-conflict-label {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  padding: 0.12rem 0.35rem;
  border-radius: 4px;
  background: #e0524d;
  color: #fff;
  font-size: 10px;
  font-weight: 900;
  letter-spacing: 0.03em;
}
.code-review-change-row.is-conflict:focus {
  outline: 2px solid #e0524d;
  outline-offset: 2px;
}

.code-review-muted {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-xs);
}
.code-review-result-content :deep(.markdown-body) {
  font-size: var(--text-sm);
  line-height: 1.55;
}
:deep(.markdown-body ul li input:disabled) {
  display: none;
}
.code-review-diff-layer {
  position: fixed;
  inset: 0;
  z-index: 3900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(31, 27, 23, 0.2);
  backdrop-filter: blur(4px);
}
.code-review-file-diff-dialog {
  display: flex;
  flex-direction: column;
  width: min(72rem, calc(100vw - 2.5rem));
  height: min(84vh, 54rem);
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 16px;
  background: #fffdf9;
  box-shadow: 0 28px 90px rgba(56, 44, 32, 0.3);
}
.code-review-file-diff-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.25rem 0.85rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.18);
}
.code-review-file-diff-header h2 {
  max-width: min(52rem, 72vw);
  margin: 0.15rem 0 0;
  overflow: hidden;
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-review-file-diff-header p {
  margin: 0.3rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}
.code-review-file-diff-body {
  display: flex;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  padding: 1rem 1.25rem 1.25rem;
}
.code-review-file-diff-body :deep(.diff-view) {
  display: flex;
  min-height: 0;
  height: 100%;
  flex: 1;
  flex-direction: column;
}
.code-review-file-diff-body :deep(.diff-view-body) {
  min-height: 0;
  flex: 1;
  max-height: none !important;
  overflow: auto;
}
.code-review-rules-dialog {
  display: flex;
  flex-direction: column;
  width: min(82rem, calc(100vw - 2.5rem));
  height: min(88vh, 60rem);
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.28);
  border-radius: 18px;
  background: #fffdf9;
  box-shadow: 0 28px 90px rgba(56, 44, 32, 0.3);
}
.code-review-rules-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 0.9rem;
  min-height: 0;
  flex: 1;
  padding: 1rem 1.25rem;
}
.code-review-markdown-source,
.code-review-markdown-preview {
  display: flex;
  min-height: 0;
  flex-direction: column;
  gap: 0.45rem;
}
.code-review-subtitle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
}
.code-review-subtitle {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 850;
}
.code-review-rule-select {
  min-width: 9rem;
  max-width: 15rem;
  height: 2rem;
  padding: 0 1.8rem 0 0.6rem;
  border: 1px solid rgba(77, 125, 99, 0.26);
  border-radius: 0.55rem;
  outline: none;
  background: linear-gradient(135deg, #fff 0%, #fffaf3 100%);
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-xs);
  font-weight: 750;
  box-shadow: var(--shadow-inset-sm);
}
.code-review-rule-select:focus {
  border-color: rgba(77, 125, 99, 0.65);
  box-shadow: var(--shadow-inset-sm), 0 0 0 3px rgba(77, 125, 99, 0.1);
}
.code-review-markdown-source textarea {
  width: 100%;
  min-height: 0;
  flex: 1;
  resize: none;
  padding: 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.25);
  border-radius: 10px;
  outline: none;
  background: #2d2925;
  color: #f6efe5;
  font:
    12.5px/1.55 ui-monospace,
    SFMono-Regular,
    Menlo,
    Monaco,
    Consolas,
    monospace;
}
.code-review-markdown-source textarea:focus {
  border-color: rgba(77, 125, 99, 0.7);
  box-shadow: 0 0 0 3px rgba(77, 125, 99, 0.12);
}
.code-review-preview-scroll {
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding: 0.8rem 1rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 10px;
  background: #fff;
}
.code-review-preview-scroll :deep(.markdown-body) {
  font-size: var(--text-sm);
}
.code-review-rules-actions {
  display: flex;
  justify-content: flex-end;
  padding: 0.85rem 1.25rem 1rem;
  border-top: 1px solid rgba(184, 149, 106, 0.16);
}
.code-review-rules-actions button {
  height: 2.25rem;
  padding: 0 1.1rem;
  border: 1px solid #3f6f59;
  border-radius: 8px;
  background: #4d7d63;
  color: #fff;
  font-weight: 850;
}
.code-review-dialog-motion-enter-active,
.code-review-dialog-motion-leave-active,
.code-review-rules-motion-enter-active,
.code-review-rules-motion-leave-active {
  transition: opacity 0.2s ease;
}
.code-review-dialog-motion-enter-from,
.code-review-dialog-motion-leave-to,
.code-review-rules-motion-enter-from,
.code-review-rules-motion-leave-to {
  opacity: 0;
}
@media (max-width: 900px) {
  .code-review-controls {
    flex-wrap: wrap;
  }
  .code-review-branch-field {
    flex-basis: calc(50% - 1.5rem);
  }
  .code-review-stage-grid {
    grid-template-columns: 1fr;
    overflow: auto;
  }
  .code-review-diff-pane,
  .code-review-result-pane {
    min-height: 24rem;
  }
  .code-review-rules-grid {
    grid-template-columns: 1fr;
    overflow: auto;
  }
  .code-review-markdown-source,
  .code-review-markdown-preview {
    min-height: 22rem;
  }
}
</style>

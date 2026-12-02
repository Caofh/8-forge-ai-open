<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import type { GitTreeBranchNode } from "@shared/agents/types";

type BranchDivergence = {
  ahead: number;
  behind: number;
};

const props = withDefaults(
  defineProps<{
    nodes: GitTreeBranchNode[];
    prefix?: string;
    remote?: boolean;
    level?: number;
    selectedBranchName?: string;
    currentBranch?: string;
    openBranches?: Record<string, boolean>;
    remoteOpenBranches?: Record<string, boolean>;
    branchDivergences?: Record<string, BranchDivergence>;
    untrackedBranches?: Record<string, boolean>;
  }>(),
  {
    prefix: "",
    remote: false,
    level: 0,
    selectedBranchName: "",
    currentBranch: "",
    openBranches: () => ({}),
    remoteOpenBranches: () => ({}),
    branchDivergences: () => ({}),
    untrackedBranches: () => ({}),
  },
);

const emit = defineEmits<{
  (
    event: "branch-click",
    path: string,
    hasChildren: boolean,
    remote: boolean,
  ): void;
  (
    event: "branch-context-menu",
    path: string,
    sourceEvent: MouseEvent,
    remote: boolean,
  ): void;
  (
    event: "branch-dblclick",
    path: string,
    hasChildren: boolean,
    remote: boolean,
  ): void;
}>();

defineOptions({ name: "GitTreeBranchTree" });

const { t } = useI18n({ useScope: "global" });
const untrackedTooltip = ref({
  visible: false,
  left: 0,
  top: 0,
});
const untrackedTooltipText = "当前分支尚未跟踪远端分支";

function gt(key: string, params?: Record<string, unknown>) {
  return t(`gitTree.${key}`, params ?? {});
}

function branchNodePath(prefix: string, node: GitTreeBranchNode) {
  return prefix ? `${prefix}/${node.name}` : node.name;
}

function isBranchExpanded(path: string) {
  const state = props.remote ? props.remoteOpenBranches : props.openBranches;
  return state[path] ?? true;
}

function branchDivergence(path: string) {
  return props.branchDivergences[path] ?? { ahead: 0, behind: 0 };
}

function hasBranchDivergence(path: string) {
  const divergence = branchDivergence(path);
  return divergence.ahead > 0 || divergence.behind > 0;
}

function isUntrackedLocalBranch(path: string, hasChildren: boolean) {
  return !props.remote && !hasChildren && props.untrackedBranches[path] === true;
}

function branchNodeTitle(path: string, hasChildren: boolean) {
  if (isUntrackedLocalBranch(path, hasChildren)) {
    return "";
  }
  return hasChildren ? path : `${path} (${gt('branchTree.switchHint')})`;
}

function branchNodeAriaLabel(path: string, hasChildren: boolean) {
  if (isUntrackedLocalBranch(path, hasChildren)) {
    return untrackedTooltipText;
  }
  return hasChildren
    ? gt(
        isBranchExpanded(path)
          ? 'branchTree.collapseBranch'
          : 'branchTree.expandBranch',
        { branch: path },
      )
    : gt('branchTree.selectBranch', { branch: path });
}

function showUntrackedTooltip(event: MouseEvent | FocusEvent, path: string, hasChildren: boolean) {
  if (!isUntrackedLocalBranch(path, hasChildren)) return;
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  const rect = target.getBoundingClientRect();
  untrackedTooltip.value = {
    visible: true,
    left: Math.min(rect.right + 8, window.innerWidth - 12),
    top: rect.top + rect.height / 2,
  };
}

function hideUntrackedTooltip() {
  untrackedTooltip.value = {
    ...untrackedTooltip.value,
    visible: false,
  };
}

function handleBranchClick(path: string, hasChildren: boolean) {
  emit("branch-click", path, hasChildren, props.remote);
}

function handleBranchContextMenu(
  path: string,
  event: MouseEvent,
  hasChildren: boolean,
) {
  if (hasChildren) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  emit("branch-context-menu", path, event, props.remote);
}

function handleBranchDblClick(path: string, hasChildren: boolean) {
  emit("branch-dblclick", path, hasChildren, props.remote);
}
</script>

<style scoped>
.branch-node {
  position: relative;
}

.branch-untracked-tooltip {
  position: fixed;
  z-index: 3200;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  max-width: calc(100vw - 1.5rem);
  padding: 0.32rem 0.56rem;
  border: 1px solid rgba(185, 67, 53, 0.28);
  border-radius: 0.48rem;
  background: rgba(255, 241, 239, 0.98);
  color: #b94335;
  font-size: 11.5px;
  font-weight: 850;
  line-height: 1;
  box-shadow: 0 0.55rem 1.35rem rgba(66, 56, 45, 0.16);
  transform: translateY(-50%);
  pointer-events: none;
}

:deep(.branch-leaf.untracked),
:deep(.branch-folder.untracked) {
  color: #b94335;
}

:deep(.branch-leaf.untracked .branch-prefix) {
  color: #b94335;
}

</style>

<template>
  <div
    class="branch-tree"
    :class="remote ? 'branch-tree-remote' : 'branch-tree-local'"
    :style="{ '--branch-level': String(level) }"
  >
    <div
      v-for="node in nodes"
      :key="branchNodePath(prefix, node)"
      class="branch-node"
    >
      <button
        type="button"
        :class="[
          node.children.length ? 'branch-folder' : 'branch-leaf',
          {
            active:
              !node.children.length &&
              selectedBranchName === branchNodePath(prefix, node),
            untracked: isUntrackedLocalBranch(
              branchNodePath(prefix, node),
              node.children.length > 0,
            ),
          },
        ]"
        :data-branch-path="branchNodePath(prefix, node)"
        :data-branch-remote="remote ? 'true' : 'false'"
        :title="
          branchNodeTitle(
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
        :aria-label="
          branchNodeAriaLabel(
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
        :aria-expanded="
          node.children.length
            ? isBranchExpanded(branchNodePath(prefix, node))
            : undefined
        "
        @mouseenter="
          showUntrackedTooltip(
            $event,
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
        @mouseleave="hideUntrackedTooltip"
        @focus="
          showUntrackedTooltip(
            $event,
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
        @blur="hideUntrackedTooltip"
        @click="
          handleBranchClick(
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
        @contextmenu="
          handleBranchContextMenu(
            branchNodePath(prefix, node),
            $event,
            node.children.length > 0,
          )
        "
        @dblclick="
          handleBranchDblClick(
            branchNodePath(prefix, node),
            node.children.length > 0,
          )
        "
      >
        <span
          class="branch-prefix"
          :class="{
            expanded:
              node.children.length &&
              isBranchExpanded(branchNodePath(prefix, node)),
          }"
        >
          <svg
            v-if="node.children.length"
            viewBox="0 0 20 20"
            aria-hidden="true"
            class="branch-toggle-icon"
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
          <template v-else-if="currentBranch === branchNodePath(prefix, node)">
            ●
          </template>
        </span>
        <span class="branch-name-text">{{ node.name }}</span>
        <span
          v-if="
            !node.children.length &&
            hasBranchDivergence(branchNodePath(prefix, node))
          "
          class="branch-divergence-badge"
          :title="
            gt('branchTree.divergenceTitle', {
              ahead: branchDivergence(branchNodePath(prefix, node)).ahead,
              behind: branchDivergence(branchNodePath(prefix, node)).behind,
            })
          "
        >
          <span
            v-if="branchDivergence(branchNodePath(prefix, node)).ahead > 0"
            class="branch-divergence-ahead"
          >
            {{ branchDivergence(branchNodePath(prefix, node)).ahead }}
            <span aria-hidden="true">↑</span>
          </span>
          <span
            v-if="branchDivergence(branchNodePath(prefix, node)).behind > 0"
            class="branch-divergence-behind"
          >
            {{ branchDivergence(branchNodePath(prefix, node)).behind }}
            <span aria-hidden="true">↓</span>
          </span>
        </span>
      </button>
      <div
        v-if="node.children.length"
        class="branch-children"
        :style="{
          display: 'grid',
          gridTemplateRows: isBranchExpanded(branchNodePath(prefix, node))
            ? '1fr'
            : '0fr',
          overflow: 'hidden',
          opacity: isBranchExpanded(branchNodePath(prefix, node)) ? '1' : '0',
          transform: isBranchExpanded(branchNodePath(prefix, node))
            ? 'translateY(0)'
            : 'translateY(-0.2rem)',
          pointerEvents: isBranchExpanded(branchNodePath(prefix, node))
            ? 'auto'
            : 'none',
        }"
      >
        <div class="branch-children-inner">
          <GitTreeBranchTree
            :nodes="node.children"
            :prefix="branchNodePath(prefix, node)"
            :remote="remote"
            :level="level + 1"
            :selected-branch-name="selectedBranchName"
            :current-branch="currentBranch"
            :open-branches="openBranches"
            :remote-open-branches="remoteOpenBranches"
            :branch-divergences="branchDivergences"
            :untracked-branches="untrackedBranches"
            @branch-click="
              (path, hasChildren, eventRemote) =>
                emit('branch-click', path, hasChildren, eventRemote)
            "
            @branch-context-menu="
              (path, sourceEvent, eventRemote) =>
                emit('branch-context-menu', path, sourceEvent, eventRemote)
            "
            @branch-dblclick="
              (path, hasChildren, eventRemote) =>
                emit('branch-dblclick', path, hasChildren, eventRemote)
            "
          />
        </div>
      </div>
    </div>
  </div>
  <Teleport to="body">
    <span
      v-if="untrackedTooltip.visible"
      class="branch-untracked-tooltip"
      :style="{
        left: `${untrackedTooltip.left}px`,
        top: `${untrackedTooltip.top}px`,
      }"
      role="tooltip"
    >
      {{ untrackedTooltipText }}
    </span>
  </Teleport>
</template>

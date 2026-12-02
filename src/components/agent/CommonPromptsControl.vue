<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch, watchEffect } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { useToast } from "@/composables/useToast";
import type { ProjectCommonPrompt, WorkspaceProject } from "@shared/agents/types";

const { t } = useI18n({ useScope: "global" });
const { show: showToast } = useToast();

const props = defineProps<{
  projectId: string;
  projectName: string;
  prompts: ProjectCommonPrompt[];
  disabled?: boolean;
}>();

const emit = defineEmits<{
  select: [content: string];
  changed: [project: WorkspaceProject];
}>();

const triggerRef = ref<HTMLButtonElement | null>(null);
const menuRef = ref<HTMLElement | null>(null);
const menuOpen = ref(false);
const menuStyle = ref<Record<string, string>>({});
const search = ref("");
const managerOpen = ref(false);
const editorOpen = ref(false);
const editingId = ref("");
const saving = ref(false);
const error = ref("");
const deleteTarget = ref<ProjectCommonPrompt | null>(null);
const draft = reactive({ name: "", content: "" });
// 左侧列表的多选：selectedIds 存的是提示词 id，顺序无关（落盘时以 props.prompts 为准）。
const selectedIds = ref<string[]>([]);
const batchDeleteOpen = ref(false);
const selectAllRef = ref<HTMLInputElement | null>(null);
// 提示词管理弹窗左侧列表的拖拽排序：拖拽期间用 orderIds 作为临时顺序，
// 松手（dragend）后才落盘，避免每次划过都写一次工作区文件。
const dragSortId = ref("");
const orderIds = ref<string[]>([]);
// 拖拽过程中的「虚影」（drag image）沿用浏览器原生的那张，保持可见；
// 松手时 Chromium 把虚影动画飞回起点的回弹效果，本质是它对「无效放置」
// （dropEffect 最终为 none）的处理，所以下面的 dragover 全部无条件
// preventDefault，让这次拖拽始终被判定为有效放置，回弹动画就不会出现。

const orderedPrompts = computed(() => {
  if (!orderIds.value.length) return props.prompts;
  const map = new Map(props.prompts.map((prompt) => [prompt.id, prompt]));
  const ordered = orderIds.value
    .map((id) => map.get(id))
    .filter((prompt): prompt is ProjectCommonPrompt => !!prompt);
  // 兜底：id 集合不一致时（例如拖拽中外部改了数据）直接退回原始顺序。
  return ordered.length === props.prompts.length ? ordered : props.prompts;
});

const filteredPrompts = computed(() => {
  const keyword = search.value.trim().toLowerCase();
  if (!keyword) return props.prompts;
  return props.prompts.filter((prompt) => (
    prompt.name.toLowerCase().includes(keyword)
    || prompt.content.toLowerCase().includes(keyword)
  ));
});

// 多选相关的派生状态：只按当前列表里仍存在的 id 计算，避免删完之后残留脏 id。
// 顺序沿用列表的显示顺序，批量复制到目标项目时保持和目标端一致的先后。
const selectedPrompts = computed(() => (
  orderedPrompts.value.filter((prompt) => selectedIds.value.includes(prompt.id))
));
const selectedCount = computed(() => selectedPrompts.value.length);
const allSelected = computed(() => !!props.prompts.length && selectedCount.value === props.prompts.length);
// 全选框的 indeterminate（部分选中）只能用 DOM 属性设置。
watchEffect(() => {
  const input = selectAllRef.value;
  if (input) input.indeterminate = selectedCount.value > 0 && !allSelected.value;
});

function isPromptSelected(id: string) {
  return selectedIds.value.includes(id);
}

function togglePromptSelected(id: string, checked: boolean) {
  if (checked) {
    if (!selectedIds.value.includes(id)) selectedIds.value = [...selectedIds.value, id];
    return;
  }
  selectedIds.value = selectedIds.value.filter((item) => item !== id);
}

function toggleSelectAll(checked: boolean) {
  selectedIds.value = checked ? props.prompts.map((prompt) => prompt.id) : [];
}

function clearSelection() {
  selectedIds.value = [];
  batchDeleteOpen.value = false;
}

const managerTitle = computed(() => t("agent.commonPromptsManagerTitle", { project: props.projectName }));

function promptPreview(content: string) {
  return content.trim().replace(/\s+/g, " ");
}

async function updateMenuPosition() {
  const trigger = triggerRef.value;
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(420, Math.max(340, window.innerWidth - 24));
  const margin = 12;
  const left = Math.min(
    Math.max(rect.left, margin),
    window.innerWidth - width - margin,
  );
  menuStyle.value = {
    left: `${Math.round(left)}px`,
    bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
    width: `${Math.round(width)}px`,
  };
  await nextTick();
}

async function toggleMenu() {
  if (props.disabled || !props.projectId) return;
  menuOpen.value = !menuOpen.value;
  search.value = "";
  if (menuOpen.value) await updateMenuPosition();
}

function closeMenu() {
  menuOpen.value = false;
  search.value = "";
}

function selectPrompt(prompt: ProjectCommonPrompt) {
  emit("select", prompt.content);
  closeMenu();
}

function openManager() {
  closeMenu();
  error.value = "";
  editorOpen.value = false;
  editingId.value = "";
  clearSelection();
  managerOpen.value = true;
}

function closeManager() {
  if (saving.value) return;
  managerOpen.value = false;
  editorOpen.value = false;
  editingId.value = "";
  error.value = "";
  clearSelection();
  resetDragSort();
}

function resetDragSort() {
  dragSortId.value = "";
  orderIds.value = [];
}

function startCreate() {
  editingId.value = "";
  draft.name = "";
  draft.content = "";
  error.value = "";
  editorOpen.value = true;
  void nextTick(() => {
    document.querySelector<HTMLInputElement>(".common-prompt-name-input")?.focus();
  });
}

function startEdit(prompt: ProjectCommonPrompt) {
  editingId.value = prompt.id;
  draft.name = prompt.name;
  draft.content = prompt.content;
  error.value = "";
  editorOpen.value = true;
}

function cancelEditor() {
  if (saving.value) return;
  editorOpen.value = false;
  editingId.value = "";
  draft.name = "";
  draft.content = "";
  error.value = "";
}

async function persist(prompts: ProjectCommonPrompt[]) {
  saving.value = true;
  error.value = "";
  try {
    const project = await bridge.agent.setProjectCommonPrompts(props.projectId, prompts);
    emit("changed", project);
    return true;
  } catch (value) {
    error.value = value instanceof Error ? value.message : String(value);
    return false;
  } finally {
    saving.value = false;
  }
}

async function saveEditor() {
  const name = draft.name.trim();
  const content = draft.content.trim();
  if (!name || !content || saving.value) {
    error.value = !name
      ? t("agent.commonPromptsNameRequired")
      : !content
        ? t("agent.commonPromptsContentRequired")
        : error.value;
    return;
  }

  const timestamp = new Date().toISOString();
  const prompts = editingId.value
    ? props.prompts.map((prompt) => (
        prompt.id === editingId.value
          ? { ...prompt, name, content, updatedAt: timestamp }
          : prompt
      ))
    : [
        {
          id: crypto.randomUUID(),
          name,
          content,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        ...props.prompts,
      ];
  if (await persist(prompts)) cancelEditor();
}

function requestDelete(prompt: ProjectCommonPrompt) {
  deleteTarget.value = prompt;
}

function cancelDelete() {
  if (saving.value) return;
  deleteTarget.value = null;
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || saving.value) return;
  if (await persist(props.prompts.filter((prompt) => prompt.id !== target.id))) {
    deleteTarget.value = null;
    selectedIds.value = selectedIds.value.filter((id) => id !== target.id);
    if (editingId.value === target.id) cancelEditor();
  }
}

// 批量删除：确认后一次性把剩余提示词整体落盘（与单条删除同一个接口）。
function requestBatchDelete() {
  if (!selectedCount.value || saving.value) return;
  batchDeleteOpen.value = true;
}

function cancelBatchDelete() {
  if (saving.value) return;
  batchDeleteOpen.value = false;
}

async function confirmBatchDelete() {
  if (!selectedCount.value || saving.value) return;
  const removing = new Set(selectedIds.value);
  const next = props.prompts.filter((prompt) => !removing.has(prompt.id));
  if (await persist(next)) {
    if (editingId.value && removing.has(editingId.value)) cancelEditor();
    clearSelection();
  }
}

// 复制到其他项目：把选中的提示词作为新条目，追加到目标项目提示词列表的最前面
// （与「新增」一致：新数据插到列表头部）。目标项目列表直接取工作区项目，
// 其中已带 commonPrompts，因此不需要额外再查一次详情。单条复制与批量复制共用这套逻辑，
// 区别只是 copySources 里有 1 条还是 N 条。
const copySources = ref<ProjectCommonPrompt[]>([]);
const copyProjects = ref<WorkspaceProject[]>([]);
const copyTargetId = ref("");
const copyLoading = ref(false);
const copying = ref(false);
const copyError = ref("");
const copyIsBatch = computed(() => copySources.value.length > 1);

async function openCopyDialog(prompts: ProjectCommonPrompt[] | ProjectCommonPrompt) {
  const list = Array.isArray(prompts) ? prompts : [prompts];
  if (!list.length) return;
  closeMenu();
  copySources.value = list;
  copyTargetId.value = "";
  copyError.value = "";
  copyLoading.value = true;
  copyProjects.value = [];
  try {
    const projects = await bridge.agent.listProjects();
    // 只保留目标项目（排除当前项目本身，复制给自己没有意义）。
    copyProjects.value = projects.filter((project) => project.id !== props.projectId);
  } catch (value) {
    copyError.value = value instanceof Error ? value.message : String(value);
  } finally {
    copyLoading.value = false;
  }
}

function cancelCopy() {
  if (copying.value) return;
  copySources.value = [];
  copyTargetId.value = "";
  copyError.value = "";
  copyProjects.value = [];
}

async function confirmCopy() {
  const sources = copySources.value;
  const target = copyProjects.value.find((project) => project.id === copyTargetId.value);
  if (!sources.length || !target || copying.value) return;
  copying.value = true;
  copyError.value = "";
  try {
    // 目标项目的提示词可能在弹窗打开后被别处改过，落盘前重新拉一次最新数据，
    // 避免用快照覆盖掉新增的内容。
    let existing = target.commonPrompts ?? [];
    try {
      const latest = (await bridge.agent.listProjects()).find((project) => project.id === target.id);
      if (latest) existing = latest.commonPrompts ?? [];
    } catch {
      // 拉取失败就退回快照，至少不让复制操作直接失败。
    }
    const timestamp = new Date().toISOString();
    // 批量复制时保持源列表本身的先后顺序（复制过去的头部顺序和源顺序一致）。
    const created: ProjectCommonPrompt[] = sources.map((source) => ({
      id: crypto.randomUUID(),
      name: source.name,
      content: source.content,
      createdAt: timestamp,
      updatedAt: timestamp,
    }));
    const updated = await bridge.agent.setProjectCommonPrompts(target.id, [...created, ...existing]);
    // 主进程返回的就是目标项目的最新快照（已包含刚复制进来的条目）。
    // 通过 changed 交给父组件按 id 替换工作区里的项目数据，之后切到目标项目时
    // 常用提示词列表立刻是最新的，不必刷新页面。
    if (updated) emit("changed", updated);
    const count = created.length;
    copying.value = false;
    cancelCopy();
    showToast(
      count > 1
        ? t("agent.commonPromptsBatchCopySuccess", { count, project: target.name })
        : t("agent.commonPromptsCopySuccess", { project: target.name }),
      "success",
    );
  } catch (value) {
    copyError.value = value instanceof Error ? value.message : String(value);
  } finally {
    copying.value = false;
  }
}

// 左侧列表的拖拽排序：划过目标行时即时换位（只改本地 orderIds），
// 松手时才把最终顺序整体落盘，避免每次划过都写一次工作区文件；
// 落盘失败则丢弃临时顺序，列表自动回退到 props 的原始顺序。
function handlePromptDragStart(prompt: ProjectCommonPrompt, event: DragEvent) {
  if (saving.value) {
    event.preventDefault();
    return;
  }
  dragSortId.value = prompt.id;
  orderIds.value = props.prompts.map((item) => item.id);
  // 拖拽期间把整个文档都变成有效放置区：只要 dragover 被 preventDefault，
  // 浏览器就不会在松手时把虚影动画飞回起点（那是「无效放置」才有的回弹）。
  document.addEventListener("dragover", handleGlobalDragOver, true);
  document.addEventListener("drop", handleGlobalDrop, true);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    // Firefox 需要写入数据才会真正开始拖拽。
    event.dataTransfer.setData("text/plain", prompt.id);
  }
}

// 拖拽过程中的全局 dragover：只负责让这次拖拽被判定为「有效放置」。
function handleGlobalDragOver(event: DragEvent) {
  if (!dragSortId.value) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
}

// 全局 drop 同样标记为已处理，避免松手落在列表外部时被当成无效放置而回弹虚影。
// 不阻止冒泡，行上的 @drop 仍会正常触发排序落盘。
function handleGlobalDrop(event: DragEvent) {
  if (!dragSortId.value) return;
  event.preventDefault();
}

function handlePromptDragOver(prompt: ProjectCommonPrompt, event: DragEvent) {
  if (saving.value || !dragSortId.value) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  if (dragSortId.value === prompt.id) return;
  const fromIndex = orderIds.value.indexOf(dragSortId.value);
  const toIndex = orderIds.value.indexOf(prompt.id);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
  const next = [...orderIds.value];
  next.splice(fromIndex, 1);
  next.splice(toIndex, 0, dragSortId.value);
  orderIds.value = next;
}

async function handlePromptDragEnd() {
  document.removeEventListener("dragover", handleGlobalDragOver, true);
  document.removeEventListener("drop", handleGlobalDrop, true);
  const sourceId = dragSortId.value;
  if (!sourceId) return;
  // 必须先取顺序：清掉 orderIds 就会退回 props 的原始顺序。
  const prompts = orderedPrompts.value;
  dragSortId.value = "";
  const unchanged = prompts.every((prompt, index) => prompt.id === props.prompts[index]?.id);
  if (unchanged) {
    orderIds.value = [];
    return;
  }
  // 成功后 props 会带回新顺序，由 watcher 确认后再清临时顺序，
  // 避免列表先跳回旧顺序再变回来；失败时立刻丢弃，列表回到原顺序。
  const ok = await persist(prompts);
  if (!ok) orderIds.value = [];
}

function handleDocumentClick(event: MouseEvent) {
  if (!menuOpen.value) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (!triggerRef.value?.contains(target) && !menuRef.value?.contains(target)) closeMenu();
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (copySources.value.length) cancelCopy();
  else if (batchDeleteOpen.value) cancelBatchDelete();
  else if (deleteTarget.value) cancelDelete();
  else if (editorOpen.value) cancelEditor();
  else if (managerOpen.value) closeManager();
  else closeMenu();
}

watch(() => props.prompts.map((prompt) => prompt.id).join("|"), () => {
  // 列表本身变化（删除、外部更新）后清掉已经不存在的选中项，避免计数虚高。
  if (selectedIds.value.length) {
    const alive = new Set(props.prompts.map((prompt) => prompt.id));
    const next = selectedIds.value.filter((id) => alive.has(id));
    if (next.length !== selectedIds.value.length) selectedIds.value = next;
  }
  // 父组件回传的顺序与临时顺序一致时，丢掉临时顺序，之后一律以 props 为准。
  if (!orderIds.value.length) return;
  if (props.prompts.map((prompt) => prompt.id).join("|") === orderIds.value.join("|")) {
    orderIds.value = [];
  }
});

watch(() => props.projectId, () => {
  closeMenu();
  closeManager();
  cancelCopy();
});

onMounted(() => {
  document.addEventListener("click", handleDocumentClick, true);
  document.addEventListener("keydown", handleKeydown);
  window.addEventListener("resize", updateMenuPosition);
});

onBeforeUnmount(() => {
  document.removeEventListener("click", handleDocumentClick, true);
  document.removeEventListener("keydown", handleKeydown);
  document.removeEventListener("dragover", handleGlobalDragOver, true);
  document.removeEventListener("drop", handleGlobalDrop, true);
  window.removeEventListener("resize", updateMenuPosition);
});
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="common-prompts-trigger"
    :class="{ open: menuOpen }"
    :disabled="disabled || !projectId"
    :aria-label="t('agent.commonPromptsTitle')"
    :aria-expanded="menuOpen"
    :title="t('agent.commonPromptsTitle')"
    @click.stop="toggleMenu"
  >
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path fill="currentColor" d="M3.25 2A1.25 1.25 0 0 0 2 3.25v7.5C2 11.44 2.56 12 3.25 12H5v2.15a.5.5 0 0 0 .82.38L8.86 12h3.89c.69 0 1.25-.56 1.25-1.25v-7.5C14 2.56 13.44 2 12.75 2h-9.5ZM3 3.25A.25.25 0 0 1 3.25 3h9.5a.25.25 0 0 1 .25.25v7.5a.25.25 0 0 1-.25.25H8.68a.5.5 0 0 0-.32.12L6 13.08V11H3.25a.25.25 0 0 1-.25-.25v-7.5Zm2 2.1a.5.5 0 0 0 0 1h6a.5.5 0 0 0 0-1H5Zm0 2.3a.5.5 0 0 0 0 1h4.2a.5.5 0 0 0 0-1H5Z" />
    </svg>
    <span>{{ t('agent.commonPromptsTitle') }}</span>
    <span v-if="prompts.length" class="common-prompts-count">{{ prompts.length }}</span>
    <svg class="common-prompts-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
    </svg>
  </button>

  <Teleport to="body">
    <Transition name="common-prompt-menu">
      <section
        v-if="menuOpen"
        ref="menuRef"
        class="common-prompts-menu"
        :style="menuStyle"
        @click.stop
      >
        <header class="common-prompts-menu-head">
          <div class="common-prompts-menu-copy">
            <span class="common-prompts-menu-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16"><path fill="currentColor" d="M8 1.5 9.1 5l3.4 1.1-3.4 1.1L8 10.5 6.9 7.2 3.5 6.1 6.9 5 8 1.5Zm4 8 .55 1.7 1.7.55-1.7.55L12 14l-.55-1.7-1.7-.55 1.7-.55L12 9.5Z" /></svg>
            </span>
            <div>
              <strong>{{ t('agent.commonPromptsTitle') }}</strong>
              <small>{{ t('agent.commonPromptsDescription') }}</small>
            </div>
          </div>
          <button type="button" class="common-prompts-manage" @click="openManager">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M7.3 1.5h1.4l.35 1.3c.35.1.68.24.98.41l1.17-.67.99.99-.67 1.17c.17.3.31.63.41.98l1.3.35v1.4l-1.3.35c-.1.35-.24.68-.41.98l.67 1.17-.99.99-1.17-.67c-.3.17-.63.31-.98.41l-.35 1.3H7.3l-.35-1.3a4.6 4.6 0 0 1-.98-.41l-1.17.67-.99-.99.67-1.17a4.6 4.6 0 0 1-.41-.98l-1.3-.35v-1.4l1.3-.35c.1-.35.24-.68.41-.98l-.67-1.17.99-.99 1.17.67c.3-.17.63-.31.98-.41l.35-1.3ZM8 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z" /></svg>
            <span>{{ t('agent.commonPromptsManage') }}</span>
          </button>
        </header>

        <label v-if="prompts.length > 5" class="common-prompts-search">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M7 2a5 5 0 1 1-3.14 8.89l-2.25 2.25-.7-.7 2.25-2.25A5 5 0 0 1 7 2Zm0 1a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" /></svg>
          <input v-model="search" type="search" :placeholder="t('agent.commonPromptsSearchPlaceholder')" />
        </label>

        <div class="common-prompts-options">
          <button
            v-for="prompt in filteredPrompts"
            :key="prompt.id"
            type="button"
            class="common-prompts-option"
            @click="selectPrompt(prompt)"
          >
            <span class="common-prompts-option-mark" aria-hidden="true">{{ prompt.name.slice(0, 1) }}</span>
            <span class="common-prompts-option-copy">
              <strong>{{ prompt.name }}</strong>
              <small>{{ promptPreview(prompt.content) }}</small>
            </span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="m6 3.5 4.5 4.5L6 12.5l-.7-.7L9.1 8 5.3 4.2l.7-.7Z" /></svg>
          </button>
          <div v-if="!filteredPrompts.length" class="common-prompts-empty">
            <span class="common-prompts-empty-icon" aria-hidden="true">+</span>
            <strong>{{ prompts.length ? t('agent.commonPromptsNoMatch') : t('agent.commonPromptsEmpty') }}</strong>
            <small>{{ prompts.length ? t('agent.commonPromptsTryAnother') : t('agent.commonPromptsEmptyHint') }}</small>
            <button v-if="!prompts.length" type="button" @click="openManager">{{ t('agent.commonPromptsCreateFirst') }}</button>
          </div>
        </div>
        <footer v-if="prompts.length" class="common-prompts-menu-foot">{{ t('agent.commonPromptsAppendHint') }}</footer>
      </section>
    </Transition>

    <Transition name="common-prompt-modal">
      <div v-if="managerOpen" class="common-prompts-overlay" @mousedown.self="closeManager">
        <section class="common-prompts-modal" role="dialog" aria-modal="true" :aria-label="managerTitle">
          <header class="common-prompts-modal-head">
            <div>
              <p>{{ t('agent.commonPromptsProjectConfig') }}</p>
              <h2>{{ managerTitle }}</h2>
              <small>{{ t('agent.commonPromptsManagerHint') }}</small>
            </div>
            <button type="button" class="common-prompts-close" :aria-label="t('common.close')" :disabled="saving" @click="closeManager">
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
            </button>
          </header>

          <div class="common-prompts-modal-body">
            <aside class="common-prompts-list-pane">
              <div class="common-prompts-list-toolbar">
                <label class="common-prompts-select-all" :title="t('agent.commonPromptsSelectAllHint')">
                  <input
                    ref="selectAllRef"
                    type="checkbox"
                    :checked="allSelected"
                    :disabled="saving || !prompts.length"
                    @change="toggleSelectAll(($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ t('agent.commonPromptsSelectAll') }}</span>
                </label>
                <span v-if="selectedCount" class="common-prompts-list-count selected">
                  {{ t('agent.commonPromptsSelectedCount', { count: selectedCount, total: prompts.length }) }}
                </span>
                <span v-else class="common-prompts-list-count">
                  {{ t('agent.commonPromptsList') }} <strong>{{ prompts.length }}</strong>
                </span>
                <div class="common-prompts-list-toolbar-actions">
                  <template v-if="selectedCount">
                    <button
                      type="button"
                      class="ghost"
                      :disabled="saving"
                      :title="t('agent.commonPromptsBatchCopy')"
                      @click="openCopyDialog(selectedPrompts)"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.5 1.5A1.5 1.5 0 0 0 4 3v.5H3.5A1.5 1.5 0 0 0 2 5v7.5A1.5 1.5 0 0 0 3.5 14H9a1.5 1.5 0 0 0 1.5-1.5V12h.5A1.5 1.5 0 0 0 12.5 10.5V3A1.5 1.5 0 0 0 11 1.5H5.5Zm0 1H11a.5.5 0 0 1 .5.5v7.5a.5.5 0 0 1-.5.5h-.5V5A1.5 1.5 0 0 0 9 3.5H5v-.5a.5.5 0 0 1 .5-.5ZM3.5 4.5H9a.5.5 0 0 1 .5.5v7.5a.5.5 0 0 1-.5.5H3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5Z" /></svg>
                      <span>{{ t('agent.commonPromptsBatchCopy') }}</span>
                    </button>
                    <button
                      type="button"
                      class="ghost danger"
                      :disabled="saving"
                      :title="t('agent.commonPromptsBatchDelete')"
                      @click="requestBatchDelete"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7Z" /></svg>
                      <span>{{ t('agent.commonPromptsBatchDelete') }}</span>
                    </button>
                  </template>
                  <button type="button" class="primary" :disabled="saving" @click="startCreate">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
                    <span>{{ t('agent.commonPromptsAdd') }}</span>
                  </button>
                </div>
              </div>
              <div class="common-prompts-manager-list">
                <article
                  v-for="prompt in orderedPrompts"
                  :key="prompt.id"
                  class="common-prompts-list-item"
                  :class="{
                    active: editingId === prompt.id,
                    dragging: dragSortId === prompt.id,
                    selected: isPromptSelected(prompt.id),
                  }"
                  :draggable="!saving"
                  @dragstart="handlePromptDragStart(prompt, $event)"
                  @dragover="handlePromptDragOver(prompt, $event)"
                  @dragend="handlePromptDragEnd"
                  @drop.prevent="handlePromptDragEnd"
                >
                  <input
                    class="common-prompts-item-check"
                    type="checkbox"
                    :checked="isPromptSelected(prompt.id)"
                    :aria-label="prompt.name"
                    :disabled="saving"
                    draggable="false"
                    @dragstart.stop.prevent
                    @change="togglePromptSelected(prompt.id, ($event.target as HTMLInputElement).checked)"
                  />
                  <span class="common-prompts-drag-handle" :title="t('agent.commonPromptsDragHint')">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M6 3.5A1 1 0 1 1 6 5.5 1 1 0 0 1 6 3.5Zm4 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2ZM6 7a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm4 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2ZM6 10.5a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm4 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z" /></svg>
                  </span>
                  <button type="button" class="common-prompts-list-main" @click="startEdit(prompt)">
                    <strong>{{ prompt.name }}</strong>
                    <span>{{ promptPreview(prompt.content) }}</span>
                  </button>
                  <div class="common-prompts-list-actions">
                    <button type="button" :title="t('agent.commonPromptsCopyToProject')" :aria-label="t('agent.commonPromptsCopyToProject')" :disabled="saving" @click="openCopyDialog(prompt)">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.5 1.5A1.5 1.5 0 0 0 4 3v.5H3.5A1.5 1.5 0 0 0 2 5v7.5A1.5 1.5 0 0 0 3.5 14H9a1.5 1.5 0 0 0 1.5-1.5V12h.5A1.5 1.5 0 0 0 12.5 10.5V3A1.5 1.5 0 0 0 11 1.5H5.5Zm0 1H11a.5.5 0 0 1 .5.5v7.5a.5.5 0 0 1-.5.5h-.5V5A1.5 1.5 0 0 0 9 3.5H5v-.5a.5.5 0 0 1 .5-.5ZM3.5 4.5H9a.5.5 0 0 1 .5.5v7.5a.5.5 0 0 1-.5.5H3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5Z" /></svg>
                    </button>
                    <button type="button" :title="t('common.edit')" :aria-label="t('common.edit')" :disabled="saving" @click="startEdit(prompt)">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="m10.7 2.1 3.2 3.2-7.8 7.8-3.7.5.5-3.7 7.8-7.8Zm.7 1.4-7.55 7.55-.18 1.28 1.28-.18L12.5 4.6l-1.1-1.1Z" /></svg>
                    </button>
                    <button type="button" class="danger" :title="t('common.delete')" :aria-label="t('common.delete')" :disabled="saving" @click="requestDelete(prompt)">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.5 2.5A1.5 1.5 0 0 1 7 1h2a1.5 1.5 0 0 1 1.5 1.5H13a.5.5 0 0 1 0 1h-.65l-.66 9.24A2.5 2.5 0 0 1 9.2 15H6.8a2.5 2.5 0 0 1-2.49-2.26L3.65 3.5H3a.5.5 0 0 1 0-1h2.5Zm1 0h3A.5.5 0 0 0 9 2H7a.5.5 0 0 0-.5.5Zm-1.85 1 .65 9.17A1.5 1.5 0 0 0 6.8 14h2.4a1.5 1.5 0 0 0 1.5-1.33l.65-9.17h-6.7Z" /></svg>
                    </button>
                  </div>
                </article>
                <div v-if="!prompts.length" class="common-prompts-manager-empty">
                  <strong>{{ t('agent.commonPromptsEmptyManager') }}</strong>
                  <span>{{ t('agent.commonPromptsEmptyManagerHint') }}</span>
                  <button type="button" @click="startCreate">{{ t('agent.commonPromptsAddPrompt') }}</button>
                </div>
              </div>
            </aside>

            <section class="common-prompts-editor-pane">
              <form v-if="editorOpen" class="common-prompts-editor" @submit.prevent="saveEditor">
                <header>
                  <div>
                    <p>{{ editingId ? t('agent.commonPromptsEditPrompt') : t('agent.commonPromptsAddPrompt') }}</p>
                    <h3>{{ editingId ? draft.name || t('agent.commonPromptsUnnamed') : t('agent.commonPromptsCreatePrompt') }}</h3>
                  </div>
                  <button type="button" :aria-label="t('agent.commonPromptsCloseEditor')" :disabled="saving" @click="cancelEditor">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>
                  </button>
                </header>
                <label>
                  <span>{{ t('agent.commonPromptsName') }}</span>
                  <input
                    v-model="draft.name"
                    class="common-prompt-name-input"
                    type="text"
                    maxlength="80"
                    :placeholder="t('agent.commonPromptsNamePlaceholder')"
                    :disabled="saving"
                  />
                </label>
                <label class="common-prompts-content-field">
                  <span>{{ t('agent.commonPromptsContent') }}</span>
                  <textarea
                    v-model="draft.content"
                    maxlength="20000"
                    :placeholder="t('agent.commonPromptsContentPlaceholder')"
                    :disabled="saving"
                  />
                  <small>{{ draft.content.length }} / 20000</small>
                </label>
                <p v-if="error" class="common-prompts-error">{{ error }}</p>
                <footer>
                  <button type="button" :disabled="saving" @click="cancelEditor">{{ t('common.cancel') }}</button>
                  <button type="submit" class="primary" :disabled="saving || !draft.name.trim() || !draft.content.trim()">
                    {{ saving ? t('agent.commonPromptsSaving') : t('agent.commonPromptsSave') }}
                  </button>
                </footer>
              </form>
              <div v-else class="common-prompts-editor-empty">
                <span aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path fill="currentColor" d="M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5.4L9 21v-4H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 2v10h6v1.7l1.9-1.7H19V5H5Zm3 3h8v2H8V8Zm0 4h6v2H8v-2Z" /></svg>
                </span>
                <strong>{{ t('agent.commonPromptsSelectHint') }}</strong>
                <small>{{ t('agent.commonPromptsSelectHintAction') }}</small>
              </div>
            </section>
          </div>
        </section>
      </div>
    </Transition>

    <Transition name="common-prompt-modal">
      <div v-if="deleteTarget" class="common-prompt-delete-overlay" @mousedown.self="cancelDelete">
        <section class="common-prompt-delete-modal" role="alertdialog" aria-modal="true" :aria-label="t('agent.commonPromptsDelete')">
          <span class="common-prompt-delete-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path fill="currentColor" d="M7 3.5A2.5 2.5 0 0 1 9.5 1h5A2.5 2.5 0 0 1 17 3.5V4h3a1 1 0 1 1 0 2h-1.08l-.76 12.08A3.2 3.2 0 0 1 14.97 21H9.03a3.2 3.2 0 0 1-3.19-2.92L5.08 6H4a1 1 0 0 1 0-2h3v-.5ZM9 4h6v-.5a.5.5 0 0 0-.5-.5h-5a.5.5 0 0 0-.5.5V4Z" /></svg>
          </span>
          <p>{{ t('agent.commonPromptsDelete') }}</p>
          <h3>{{ t('agent.commonPromptsDeleteConfirm', { name: deleteTarget.name }) }}</h3>
          <span>{{ t('agent.commonPromptsDeleteHint') }}</span>
          <footer>
            <button type="button" :disabled="saving" @click="cancelDelete">{{ t('common.cancel') }}</button>
            <button type="button" class="danger" :disabled="saving" @click="confirmDelete">
              {{ saving ? t('agent.commonPromptsDeleting') : t('agent.commonPromptsConfirmDelete') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="common-prompt-modal">
      <div v-if="batchDeleteOpen" class="common-prompt-delete-overlay" @mousedown.self="cancelBatchDelete">
        <section class="common-prompt-delete-modal" role="alertdialog" aria-modal="true" :aria-label="t('agent.commonPromptsBatchDelete')">
          <span class="common-prompt-delete-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path fill="currentColor" d="M7 3.5A2.5 2.5 0 0 1 9.5 1h5A2.5 2.5 0 0 1 17 3.5V4h3a1 1 0 1 1 0 2h-1.08l-.76 12.08A3.2 3.2 0 0 1 14.97 21H9.03a3.2 3.2 0 0 1-3.19-2.92L5.08 6H4a1 1 0 0 1 0-2h3v-.5ZM9 4h6v-.5a.5.5 0 0 0-.5-.5h-5a.5.5 0 0 0-.5.5V4Z" /></svg>
          </span>
          <p>{{ t('agent.commonPromptsBatchDelete') }}</p>
          <h3>{{ t('agent.commonPromptsBatchDeleteConfirm', { count: selectedCount }) }}</h3>
          <span>{{ t('agent.commonPromptsBatchDeleteHint') }}</span>
          <footer>
            <button type="button" :disabled="saving" @click="cancelBatchDelete">{{ t('common.cancel') }}</button>
            <button type="button" class="danger" :disabled="saving" @click="confirmBatchDelete">
              {{ saving ? t('agent.commonPromptsDeleting') : t('agent.commonPromptsConfirmDelete') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>

    <Transition name="common-prompt-modal">
      <div v-if="copySources.length" class="common-prompt-delete-overlay common-prompt-copy-overlay" @mousedown.self="cancelCopy">
        <section class="common-prompt-copy-modal" role="dialog" aria-modal="true" :aria-label="t('agent.commonPromptsCopyToProject')">
          <header class="common-prompt-copy-head">
            <div>
              <p>{{ copyIsBatch ? t('agent.commonPromptsBatchCopyKicker') : t('agent.commonPromptsCopyKicker') }}</p>
              <h3>{{ t('agent.commonPromptsCopyToProject') }}</h3>
              <small>{{ copyIsBatch ? t('agent.commonPromptsBatchCopyHint') : t('agent.commonPromptsCopyHint') }}</small>
            </div>
            <button type="button" :aria-label="t('common.close')" :disabled="copying" @click="cancelCopy">
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
            </button>
          </header>

          <div class="common-prompt-copy-source" :class="{ batch: copyIsBatch }">
            <strong v-if="copyIsBatch">{{ t('agent.commonPromptsBatchCopySource', { count: copySources.length }) }}</strong>
            <span v-if="copyIsBatch">{{ copySources.map((item) => item.name).join('、') }}</span>
            <template v-else>
              <strong>{{ copySources[0]?.name }}</strong>
              <span>{{ promptPreview(copySources[0]?.content ?? '') }}</span>
            </template>
          </div>

          <div class="common-prompt-copy-list">
            <div v-if="copyLoading" class="common-prompt-copy-empty">{{ t('common.loading') }}</div>
            <template v-else>
              <button
                v-for="project in copyProjects"
                :key="project.id"
                type="button"
                class="common-prompt-copy-item"
                :class="{ active: copyTargetId === project.id }"
                :disabled="copying"
                @click="copyTargetId = project.id"
              >
                <span class="common-prompt-copy-item-main">
                  <strong>{{ project.name }}</strong>
                  <small>{{ project.rootPath }}</small>
                </span>
                <span class="common-prompt-copy-item-count">
                  {{ t('agent.commonPromptsCopyCount', { count: (project.commonPrompts ?? []).length }) }}
                </span>
              </button>
              <div v-if="!copyProjects.length" class="common-prompt-copy-empty">
                {{ t('agent.commonPromptsCopyNoTarget') }}
              </div>
            </template>
          </div>

          <p v-if="copyError" class="common-prompts-error">{{ copyError }}</p>

          <footer>
            <button type="button" :disabled="copying" @click="cancelCopy">{{ t('common.cancel') }}</button>
            <button type="button" class="primary" :disabled="copying || !copyTargetId" @click="confirmCopy">
              {{ copying ? t('agent.commonPromptsCopying') : t('agent.commonPromptsCopyConfirm') }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.common-prompts-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  max-width: min(100%, 13rem);
  height: 2rem;
  padding: 0 0.62rem;
  border: 1px solid rgba(158, 142, 122, 0.16);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.58);
  color: var(--text-secondary);
  box-shadow: var(--shadow-raised-sm);
  font-size: 12.5px;
  font-weight: 800;
}

.common-prompts-trigger:hover:not(:disabled),
.common-prompts-trigger.open {
  border-color: rgba(75, 130, 107, 0.34);
  background: rgba(255, 255, 255, 0.94);
  color: #39725c;
  transform: none;
}

.common-prompts-trigger:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.common-prompts-trigger svg {
  flex: 0 0 auto;
  width: 0.95rem;
  height: 0.95rem;
}

.common-prompts-trigger > span:not(.common-prompts-count) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompts-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.15rem;
  height: 1.15rem;
  padding: 0 0.25rem;
  border-radius: 999px;
  background: rgba(64, 124, 99, 0.12);
  color: #39725c;
  font-size: 10.5px;
  font-weight: 900;
}

.common-prompts-trigger .common-prompts-chevron {
  width: 0.72rem;
  height: 0.72rem;
  opacity: 0.68;
}

.common-prompts-menu {
  position: fixed;
  z-index: 3100;
  max-height: min(62vh, 32rem);
  overflow: hidden;
  border: 1px solid rgba(91, 113, 101, 0.2);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 22px 56px rgba(48, 63, 56, 0.18), 0 5px 16px rgba(91, 63, 37, 0.08);
  backdrop-filter: blur(18px);
  -webkit-app-region: no-drag;
}

.common-prompts-menu-head {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding: 0.8rem;
  border-bottom: 1px solid rgba(91, 113, 101, 0.12);
  background: linear-gradient(180deg, rgba(242, 249, 246, 0.96), rgba(255, 255, 255, 0.9));
}

.common-prompts-menu-copy {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0.65rem;
  align-items: start;
}

.common-prompts-menu-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 8px;
  background: #dfeee7;
  color: #39725c;
}

.common-prompts-menu-icon svg {
  width: 1rem;
  height: 1rem;
}

.common-prompts-menu-copy div {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.common-prompts-menu-copy strong {
  color: var(--text-heading);
  font-size: 14px;
  font-weight: 900;
}

.common-prompts-menu-copy small {
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.45;
}

.common-prompts-manage {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.38rem;
  width: 100%;
  height: 2.1rem;
  border: 1px solid rgba(75, 130, 107, 0.2);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.84);
  color: #39725c;
  box-shadow: 0 4px 12px rgba(48, 91, 72, 0.07);
  font-size: 12px;
  font-weight: 900;
}

.common-prompts-manage:hover {
  border-color: rgba(75, 130, 107, 0.36);
  background: #fff;
  transform: none;
}

.common-prompts-manage svg {
  width: 0.88rem;
  height: 0.88rem;
}

.common-prompts-search {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  height: 2.2rem;
  margin: 0.6rem 0.65rem 0;
  padding: 0 0.7rem;
  border: 1px solid rgba(91, 113, 101, 0.16);
  border-radius: 9px;
  background: rgba(247, 250, 248, 0.92);
}

.common-prompts-search:focus-within {
  border-color: rgba(75, 130, 107, 0.4);
  box-shadow: 0 0 0 3px rgba(75, 130, 107, 0.09);
}

.common-prompts-search svg {
  width: 0.9rem;
  height: 0.9rem;
  color: var(--text-muted);
}

.common-prompts-search input {
  min-width: 0;
  flex: 1;
  height: 100%;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 13px;
}

.common-prompts-options {
  max-height: min(34vh, 16rem);
  padding: 0.45rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.common-prompts-option {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.58rem;
  width: 100%;
  min-height: 3rem;
  padding: 0.5rem 0.55rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.common-prompts-option:hover {
  background: rgba(75, 130, 107, 0.08);
  color: var(--text);
  transform: none;
}

.common-prompts-option-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.9rem;
  height: 1.9rem;
  border: 1px solid rgba(75, 130, 107, 0.14);
  border-radius: 7px;
  background: rgba(223, 238, 231, 0.72);
  color: #39725c;
  font-size: 12px;
  font-weight: 900;
}

.common-prompts-option-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.14rem;
}

.common-prompts-option-copy strong,
.common-prompts-option-copy small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompts-option-copy strong {
  color: var(--text);
  font-size: 13px;
  font-weight: 850;
}

.common-prompts-option-copy small {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
}

.common-prompts-option > svg {
  width: 0.85rem;
  height: 0.85rem;
  color: var(--text-faint);
}

.common-prompts-empty,
.common-prompts-manager-empty,
.common-prompts-editor-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
}

.common-prompts-empty {
  min-height: 8.5rem;
  padding: 1rem;
}

.common-prompts-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.2rem;
  height: 2.2rem;
  margin-bottom: 0.5rem;
  border: 1px dashed rgba(75, 130, 107, 0.3);
  border-radius: 8px;
  color: #39725c;
  font-size: 19px;
}

.common-prompts-empty strong,
.common-prompts-manager-empty strong,
.common-prompts-editor-empty strong {
  color: var(--text-secondary);
  font-size: 13px;
}

.common-prompts-empty small,
.common-prompts-manager-empty span,
.common-prompts-editor-empty small {
  margin-top: 0.25rem;
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: 1.45;
}

.common-prompts-empty button,
.common-prompts-manager-empty button {
  height: 2rem;
  margin-top: 0.75rem;
  padding: 0 0.78rem;
  border: 0;
  border-radius: 8px;
  background: #4b826b;
  color: #fff;
  box-shadow: 0 8px 18px rgba(48, 91, 72, 0.18);
  font-size: 12px;
  font-weight: 850;
}

.common-prompts-empty button:hover,
.common-prompts-manager-empty button:hover,
.common-prompts-list-toolbar button:hover,
.common-prompts-editor footer button.primary:hover {
  color: #f4fff9;
}

.common-prompts-menu-foot {
  padding: 0.48rem 0.7rem;
  border-top: 1px solid rgba(91, 113, 101, 0.1);
  background: rgba(247, 250, 248, 0.74);
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 750;
  text-align: center;
}

.common-prompts-overlay,
.common-prompt-delete-overlay {
  position: fixed;
  inset: 0;
  z-index: 3200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(30, 38, 34, 0.34);
  backdrop-filter: blur(10px);
  -webkit-app-region: no-drag;
}

.common-prompts-overlay *,
.common-prompt-delete-overlay * {
  box-sizing: border-box;
  -webkit-app-region: no-drag;
}

.common-prompts-modal {
  display: flex;
  flex-direction: column;
  width: min(920px, calc(100vw - 3rem));
  height: min(680px, calc(100vh - 3rem));
  overflow: hidden;
  border: 1px solid rgba(91, 113, 101, 0.2);
  border-radius: 16px;
  background: #fbfcfb;
  box-shadow: 0 30px 90px rgba(30, 48, 40, 0.28);
}

.common-prompts-modal-head {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.05rem 1.2rem;
  border-bottom: 1px solid rgba(91, 113, 101, 0.14);
  background: linear-gradient(180deg, #f1f7f4, #fbfcfb);
}

.common-prompts-modal-head p,
.common-prompts-editor header p,
.common-prompt-delete-modal > p {
  margin: 0 0 0.2rem;
  color: #39725c;
  font-size: 11.5px;
  font-weight: 900;
}

.common-prompts-modal-head h2 {
  margin: 0;
  color: var(--text-heading);
  font-size: 17.5px;
  font-weight: 900;
}

.common-prompts-modal-head small {
  display: block;
  margin-top: 0.25rem;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 700;
}

.common-prompts-close,
.common-prompts-editor header button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: rgba(75, 130, 107, 0.08);
  color: var(--text-muted);
  box-shadow: none;
}

.common-prompts-close:hover,
.common-prompts-editor header button:hover {
  background: rgba(75, 130, 107, 0.14);
  color: var(--text);
  transform: none;
}

.common-prompts-close svg,
.common-prompts-editor header button svg {
  width: 0.95rem;
  height: 0.95rem;
}

.common-prompts-modal-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(17rem, 0.78fr) minmax(22rem, 1.3fr);
}

.common-prompts-list-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid rgba(91, 113, 101, 0.13);
  background: #f7f9f8;
}

.common-prompts-list-toolbar {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem 0.5rem;
  min-height: 3.3rem;
  padding: 0.6rem 0.8rem;
  border-bottom: 1px solid rgba(91, 113, 101, 0.1);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 850;
}

.common-prompts-list-toolbar strong {
  color: #39725c;
}

.common-prompts-list-count {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompts-list-count.selected {
  color: #39725c;
}

/* 全选：左侧一行，与计数并排 */
.common-prompts-select-all {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  flex: 0 0 auto;
  padding: 0.2rem 0.4rem 0.2rem 0.15rem;
  border-radius: 7px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 850;
  cursor: pointer;
  user-select: none;
}

.common-prompts-select-all input,
.common-prompts-item-check {
  width: 0.95rem;
  height: 0.95rem;
  margin: 0;
  accent-color: #4b826b;
  cursor: pointer;
}

.common-prompts-select-all input:disabled,
.common-prompts-item-check:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* 批量操作按钮：跟在全选/计数之后，「新增」位于最右 */
.common-prompts-list-toolbar-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.35rem;
  flex: 0 0 auto;
  margin-left: auto;
}

.common-prompts-list-toolbar button {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  height: 2rem;
  padding: 0 0.65rem;
  border: 0;
  border-radius: 8px;
  background: #4b826b;
  color: #fff;
  box-shadow: 0 6px 14px rgba(48, 91, 72, 0.16);
  font-size: 12px;
  font-weight: 850;
  white-space: nowrap;
}

/* 批量复制 / 批量删除：描边按钮，和主按钮「新增」区分开 */
.common-prompts-list-toolbar button.ghost {
  border: 1px solid rgba(75, 130, 107, 0.28);
  background: #fff;
  color: #39725c;
  box-shadow: 0 2px 8px rgba(44, 65, 56, 0.05);
}

.common-prompts-list-toolbar button.ghost:hover:not(:disabled) {
  border-color: rgba(75, 130, 107, 0.45);
  background: rgba(238, 246, 242, 0.9);
  color: #2f5f4b;
  transform: none;
}

.common-prompts-list-toolbar button.ghost.danger {
  border-color: rgba(185, 77, 77, 0.28);
  color: #b54747;
}

.common-prompts-list-toolbar button.ghost.danger:hover:not(:disabled) {
  border-color: rgba(185, 77, 77, 0.5);
  background: rgba(250, 232, 232, 0.72);
  color: #9d3838;
}

.common-prompts-list-toolbar button svg {
  width: 0.82rem;
  height: 0.82rem;
}

.common-prompts-manager-list {
  flex: 1;
  min-height: 0;
  padding: 0.55rem;
  overflow-y: auto;
}

.common-prompts-list-item {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.3rem;
  min-height: 3.7rem;
  margin-bottom: 0.35rem;
  padding: 0.3rem 0.3rem 0.3rem 0.8rem;
  border: 1px solid transparent;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 2px 8px rgba(44, 65, 56, 0.04);
  transition: border-color 0.14s ease, box-shadow 0.14s ease, opacity 0.14s ease, background 0.14s ease;
}

.common-prompts-list-item:hover,
.common-prompts-list-item.active {
  border-color: rgba(75, 130, 107, 0.24);
  box-shadow: inset 3px 0 0 #4b826b, 0 4px 12px rgba(44, 65, 56, 0.07);
}

/* 多选：勾选后整行浅绿底 + 左侧绿条，和「正在编辑」区分（编辑用边框+阴影） */
.common-prompts-list-item.selected {
  border-color: rgba(75, 130, 107, 0.34);
  background: rgba(238, 247, 242, 0.92);
}

.common-prompts-list-item.selected:hover,
.common-prompts-list-item.selected.active {
  border-color: rgba(75, 130, 107, 0.46);
}

.common-prompts-item-check {
  justify-self: center;
}

/* 拖拽排序：左侧抓手 + 拖动中的行 */
.common-prompts-drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.1rem;
  height: 1.6rem;
  color: rgba(120, 137, 128, 0.62);
  cursor: grab;
}

.common-prompts-drag-handle svg {
  width: 0.78rem;
  height: 0.78rem;
  pointer-events: none;
}

.common-prompts-list-item:hover .common-prompts-drag-handle {
  color: #39725c;
}

.common-prompts-list-item.dragging {
  opacity: 0.55;
  border-color: rgba(75, 130, 107, 0.42);
  box-shadow: 0 8px 20px rgba(44, 65, 56, 0.14);
  cursor: grabbing;
}

.common-prompts-list-item.dragging .common-prompts-drag-handle {
  cursor: grabbing;
}

.common-prompts-list-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.2rem;
  padding: 0.35rem 0.45rem;
  border: 0;
  background: transparent;
  color: var(--text);
  box-shadow: none;
  text-align: left;
}

.common-prompts-list-main:hover {
  transform: none;
  box-shadow: none;
}

.common-prompts-list-main strong,
.common-prompts-list-main span {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompts-list-main strong {
  font-size: 13px;
  font-weight: 850;
}

.common-prompts-list-main span {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
}

.common-prompts-list-actions {
  display: flex;
  gap: 0.18rem;
}

.common-prompts-list-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.common-prompts-list-actions button:hover {
  background: rgba(75, 130, 107, 0.09);
  color: #39725c;
  transform: none;
}

.common-prompts-list-actions button.danger:hover {
  background: rgba(190, 74, 74, 0.09);
  color: #b54747;
}

.common-prompts-list-actions svg {
  width: 0.85rem;
  height: 0.85rem;
}

.common-prompts-manager-empty {
  min-height: 100%;
  padding: 1.2rem;
}

.common-prompts-editor-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  background: #fff;
}

.common-prompts-editor {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
  padding: 1rem 1.1rem;
}

.common-prompts-editor header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.8rem;
  padding-bottom: 0.8rem;
  border-bottom: 1px solid rgba(91, 113, 101, 0.11);
}

.common-prompts-editor header h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 16px;
  font-weight: 900;
}

.common-prompts-editor label {
  display: flex;
  flex-direction: column;
  gap: 0.38rem;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 850;
}

.common-prompts-editor input,
.common-prompts-editor textarea {
  width: 100%;
  border: 1px solid rgba(91, 113, 101, 0.2);
  border-radius: 8px;
  outline: none;
  background: #fbfcfb;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 13.5px;
  font-weight: 650;
}

.common-prompts-editor input {
  height: 2.5rem;
  padding: 0 0.75rem;
}

.common-prompts-editor textarea {
  flex: 1;
  min-height: 12rem;
  padding: 0.7rem 0.75rem;
  resize: none;
  line-height: 1.55;
}

.common-prompts-editor input:focus,
.common-prompts-editor textarea:focus {
  border-color: rgba(75, 130, 107, 0.48);
  background: #fff;
  box-shadow: 0 0 0 3px rgba(75, 130, 107, 0.09);
}

.common-prompts-content-field {
  flex: 1;
  min-height: 0;
  position: relative;
}

.common-prompts-content-field small {
  position: absolute;
  right: 0.65rem;
  bottom: 0.45rem;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 750;
}

.common-prompts-error {
  margin: 0;
  padding: 0.55rem 0.65rem;
  border: 1px solid rgba(190, 74, 74, 0.16);
  border-radius: 8px;
  background: rgba(190, 74, 74, 0.06);
  color: #b54747;
  font-size: 12px;
  font-weight: 750;
}

.common-prompts-editor footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.55rem;
}

.common-prompts-editor footer button,
.common-prompt-delete-modal footer button {
  min-width: 5.5rem;
  height: 2.25rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(91, 113, 101, 0.18);
  border-radius: 8px;
  background: #fff;
  color: var(--text-secondary);
  box-shadow: 0 3px 10px rgba(44, 65, 56, 0.06);
  font-size: 12px;
  font-weight: 850;
}

.common-prompts-editor footer button.primary {
  border: 0;
  background: #4b826b;
  color: #fff;
}

.common-prompts-editor button:disabled,
.common-prompts-list-pane button:disabled,
.common-prompt-delete-modal button:disabled {
  cursor: not-allowed;
  opacity: 0.52;
}

.common-prompts-editor-empty {
  flex: 1;
  padding: 2rem;
}

.common-prompts-editor-empty > span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3.3rem;
  height: 3.3rem;
  margin-bottom: 0.75rem;
  border-radius: 10px;
  background: #e7f1ec;
  color: #39725c;
}

.common-prompts-editor-empty svg {
  width: 1.7rem;
  height: 1.7rem;
}

.common-prompt-delete-overlay {
  z-index: 3300;
  background: rgba(30, 38, 34, 0.42);
}

.common-prompt-delete-modal {
  width: min(410px, calc(100vw - 3rem));
  padding: 1.35rem;
  border: 1px solid rgba(190, 74, 74, 0.18);
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 28px 76px rgba(78, 30, 30, 0.25);
  text-align: center;
}

.common-prompt-delete-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3.6rem;
  height: 3.6rem;
  margin-bottom: 0.75rem;
  border-radius: 10px;
  background: #fae8e8;
  color: #b54747;
}

.common-prompt-delete-icon svg {
  width: 1.8rem;
  height: 1.8rem;
}

.common-prompt-delete-modal h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 16px;
  font-weight: 900;
  line-height: 1.4;
}

.common-prompt-delete-modal > span:not(.common-prompt-delete-icon) {
  display: block;
  margin-top: 0.5rem;
  color: var(--text-muted);
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.5;
}

.common-prompt-delete-modal footer {
  display: flex;
  justify-content: center;
  gap: 0.6rem;
  margin-top: 1rem;
}

.common-prompt-delete-modal footer button.danger {
  border: 0;
  background: #b94d4d;
  color: #fff;
}

/* 复制到其他项目弹窗 */
.common-prompt-copy-overlay {
  z-index: 3400;
}

.common-prompt-copy-modal {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  width: min(460px, calc(100vw - 3rem));
  max-height: min(78vh, 40rem);
  padding: 1.1rem 1.15rem 1.2rem;
  border: 1px solid rgba(91, 113, 101, 0.2);
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 28px 76px rgba(30, 48, 40, 0.26);
}

.common-prompt-copy-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.8rem;
  padding-bottom: 0.7rem;
  border-bottom: 1px solid rgba(91, 113, 101, 0.12);
}

.common-prompt-copy-head p {
  margin: 0 0 0.2rem;
  color: #39725c;
  font-size: 11.5px;
  font-weight: 900;
}

.common-prompt-copy-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: 16px;
  font-weight: 900;
}

.common-prompt-copy-head small {
  display: block;
  margin-top: 0.3rem;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
}

.common-prompt-copy-head button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.9rem;
  height: 1.9rem;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: rgba(75, 130, 107, 0.08);
  color: var(--text-muted);
  box-shadow: none;
}

.common-prompt-copy-head button:hover {
  background: rgba(75, 130, 107, 0.14);
  color: var(--text);
  transform: none;
}

.common-prompt-copy-head button svg {
  width: 0.9rem;
  height: 0.9rem;
}

.common-prompt-copy-source {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding: 0.6rem 0.7rem;
  border: 1px solid rgba(75, 130, 107, 0.16);
  border-radius: 9px;
  background: rgba(242, 249, 246, 0.8);
}

.common-prompt-copy-source strong,
.common-prompt-copy-source span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompt-copy-source strong {
  color: var(--text);
  font-size: 13px;
  font-weight: 850;
}

.common-prompt-copy-source span {
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 700;
}

/* 批量复制：来源是多条，名称需要换行展示（最多两行） */
.common-prompt-copy-source.batch span {
  display: -webkit-box;
  overflow: hidden;
  white-space: normal;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 1.5;
}

.common-prompt-copy-list {
  flex: 1;
  min-height: 4rem;
  max-height: 18rem;
  padding: 0.2rem;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.common-prompt-copy-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  width: 100%;
  min-height: 3rem;
  margin-bottom: 0.3rem;
  padding: 0.5rem 0.65rem;
  border: 1px solid rgba(91, 113, 101, 0.14);
  border-radius: 9px;
  background: #fff;
  color: var(--text-secondary);
  box-shadow: 0 2px 8px rgba(44, 65, 56, 0.04);
  text-align: left;
}

.common-prompt-copy-item:hover {
  border-color: rgba(75, 130, 107, 0.32);
  background: #fff;
  transform: none;
}

.common-prompt-copy-item.active {
  border-color: rgba(75, 130, 107, 0.5);
  background: rgba(223, 238, 231, 0.5);
  box-shadow: inset 3px 0 0 #4b826b, 0 4px 12px rgba(44, 65, 56, 0.07);
}

.common-prompt-copy-item-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.16rem;
}

.common-prompt-copy-item-main strong,
.common-prompt-copy-item-main small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.common-prompt-copy-item-main strong {
  color: var(--text);
  font-size: 13px;
  font-weight: 850;
}

.common-prompt-copy-item-main small {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
}

.common-prompt-copy-item-count {
  flex: 0 0 auto;
  color: #39725c;
  font-size: 11px;
  font-weight: 850;
}

.common-prompt-copy-empty {
  padding: 1.4rem 0.5rem;
  color: var(--text-faint);
  font-size: 12.5px;
  font-weight: 750;
  text-align: center;
}

.common-prompt-copy-modal footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.55rem;
}

.common-prompt-copy-modal footer button {
  min-width: 5.5rem;
  height: 2.25rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(91, 113, 101, 0.18);
  border-radius: 8px;
  background: #fff;
  color: var(--text-secondary);
  box-shadow: 0 3px 10px rgba(44, 65, 56, 0.06);
  font-size: 12px;
  font-weight: 850;
}

.common-prompt-copy-modal footer button.primary {
  border: 0;
  background: #4b826b;
  color: #fff;
}

.common-prompt-copy-modal button:disabled {
  cursor: not-allowed;
  opacity: 0.52;
}

.common-prompt-menu-enter-active,
.common-prompt-menu-leave-active,
.common-prompt-modal-enter-active,
.common-prompt-modal-leave-active {
  transition: opacity 0.16s ease, transform 0.16s ease;
}

.common-prompt-menu-enter-from,
.common-prompt-menu-leave-to {
  opacity: 0;
  transform: translateY(5px);
}

.common-prompt-modal-enter-from,
.common-prompt-modal-leave-to {
  opacity: 0;
}

@media (max-width: 720px) {
  .common-prompts-modal {
    width: calc(100vw - 1.5rem);
    height: calc(100vh - 1.5rem);
  }

  .common-prompts-modal-body {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(12rem, 0.8fr) minmax(18rem, 1.2fr);
  }

  .common-prompts-list-pane {
    border-right: 0;
    border-bottom: 1px solid rgba(91, 113, 101, 0.13);
  }
}
</style>

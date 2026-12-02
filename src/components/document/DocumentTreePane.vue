<script setup lang="ts">
/**
 * 文档模块左侧面板：办公空间 - 文档 两级目录。
 *
 * 交互对齐飞书云文档：hover 才出现的「+ / 重命名 / 删除」图标按钮，
 * 空间可折叠，文档可重命名 / 移动 / 删除，全部操作落到主进程 SQLite。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { DocumentMeta, DocumentSpaceNode } from "@shared/documents/types";

const props = defineProps<{
  tree: DocumentSpaceNode[];
  activeDocumentId: string;
  loading?: boolean;
  /**
   * 已折叠的空间 id 集合（由父级持有）。
   *
   * 父级在进模块时把它填成「全部空间」，搜索期间换成「全部展开」，
   * 组件只负责渲染，不自行推断。
   */
  collapsedSpaceIds: string[];
  filter?: string;
  /** 文档已保存但树未刷新的 id（用于展示「保存中」轻微状态） */
  pendingDocumentIds?: string[];
  /** 新建空间后需要立刻进入重命名输入态的空间 id */
  autoRenameSpaceId?: string;
}>();

const emit = defineEmits<{
  "select-document": [documentId: string];
  "toggle-space": [spaceId: string];
  "create-space": [];
  "rename-space": [spaceId: string, name: string];
  "delete-space": [spaceId: string];
  "create-document": [spaceId: string];
  "import-document": [spaceId: string];
  "rename-document": [documentId: string, title: string];
  "delete-document": [documentId: string];
  /** 把文档移动到另一个办公空间 */
  "move-document": [documentId: string, spaceId: string];
  "update:filter": [value: string];
  /** 已消费「新建后重命名」标记，父级可以清掉它 */
  "auto-rename-consumed": [];
}>();

const { t } = useI18n({ useScope: "global" });

const search = computed({
  get: () => props.filter ?? "",
  set: (value: string) => emit("update:filter", value),
});

const collapsed = computed(() => new Set(props.collapsedSpaceIds));
const pending = computed(() => new Set(props.pendingDocumentIds ?? []));

/** 编辑态：`space:<id>` 或 `doc:<id>`，同一时刻只允许一个。 */
const editingKey = ref("");
const editingValue = ref("");

/**
 * 编辑态输入框。
 *
 * 模板里两处 input 都在 `v-for` 内，Vue 给它们的模板 ref 编译出 `ref_for`，
 * 因此拿到的是**数组**而不是单个元素（空间名与文档名是 `v-if` / `v-else` 二选一，
 * 所以数组里同一时刻最多只有一个元素）。取用时统一用 `?.[0]`。
 */
const nameInputRef = ref<HTMLInputElement[] | null>(null);

const filteredTree = computed(() => {
  const keyword = (props.filter ?? "").trim().toLowerCase();
  if (!keyword) return props.tree;
  return props.tree
    .map((node) => ({
      space: node.space,
      documents: node.documents.filter((doc) =>
        doc.title.toLowerCase().includes(keyword),
      ),
    }))
    .filter(
      (node) =>
        node.documents.length > 0 ||
        node.space.name.toLowerCase().includes(keyword),
    );
});

const visibleDocumentCount = computed(() =>
  filteredTree.value.reduce((total, node) => total + node.documents.length, 0),
);

function isEditing(key: string) {
  return editingKey.value === key;
}

/**
 * 进入编辑态，并**自动聚焦 + 全选**。
 *
 * 两处细节缺一不可：
 *  - 取值要用 `?.[0]`：模板里两个 input 都在 `v-for` 内，Vue 把值写成数组
 *    （见 `nameInputRef` 的说明）。老代码直接当元素用，`input?.select()` 抛
 *    「select is not a function」，而且异常发生在 `await nextTick()` 之后的回调里，
 *    不会被 Vue 的渲染错误处理兜住 —— 表现就是「输入框长出来了但没聚焦、没全选」。
 *  - 再补一发 `requestAnimationFrame`：ref 由渲染副作用绑定，虽然 `nextTick()`
 *    已在其后，但首帧（输入框尚未参与布局）时聚焦仍可能被浏览器丢掉，
 *    多等一帧最稳；拿不到元素时静默返回。
 */
async function startEdit(key: string, value: string) {
  editingKey.value = key;
  editingValue.value = value;
  await nextTick();
  focusNameInput();
  window.requestAnimationFrame(focusNameInput);
}

/** 聚焦并全选当前编辑框（`?.[0]` 见 `nameInputRef`：v-for 内的 ref 是数组）。 */
function focusNameInput() {
  const input = nameInputRef.value?.[0];
  if (!input) return;
  input.focus();
  input.select();
}

function cancelEdit() {
  editingKey.value = "";
  editingValue.value = "";
}

function commitEdit() {
  const key = editingKey.value;
  if (!key) return;
  const value = editingValue.value.trim();
  const [kind, id] = key.split(":");
  cancelEdit();
  /*
   * 空值分两种，不能一律吞掉：
   *  - 空间名：空名字的空间既没法区分也没法点选，仍然不允许（直接放弃这次编辑）；
   *  - 文档标题：**允许清空**。编辑器里删空标题是一个合法意图（先写正文、标题稍后补），
   *    列表里的行内改名必须与它同一条口径 —— 否则同一个动作在两个入口表现不一致。
   *    清空后这里什么都不补，展示层用灰色占位顶上。
   */
  if (kind === "space") {
    if (!value) return;
    emit("rename-space", id, value);
    return;
  }
  emit("rename-document", id, value);
}

function onEditKeydown(event: KeyboardEvent) {
  if (event.key === "Enter") {
    event.preventDefault();
    commitEdit();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    cancelEdit();
  }
}

function confirmDeleteSpace(node: DocumentSpaceNode, event: Event) {
  event.stopPropagation();
  const ok = window.confirm(
    t("document.deleteSpaceConfirm", { name: node.space.name }),
  );
  if (!ok) return;
  emit("delete-space", node.space.id);
}

function confirmDeleteDocument(doc: DocumentMeta, event: Event) {
  event.stopPropagation();
  const ok = window.confirm(
    // 标题可能为空（用户删掉了标题）：兜一句占位，免得弹出「确定删除文档「」吗？」。
    t("document.deleteDocumentConfirm", {
      name: doc.title.trim() || t("document.untitled"),
    }),
  );
  if (!ok) return;
  emit("delete-document", doc.id);
}

watch(
  [() => props.autoRenameSpaceId, () => props.tree],
  () => {
    const spaceId = props.autoRenameSpaceId;
    if (!spaceId) return;
    const space = props.tree.find((node) => node.space.id === spaceId)?.space;
    // 树还没刷新到该空间时先等下一次变化，避免输入框指向一个不存在的行。
    if (!space) return;
    void startEdit(`space:${spaceId}`, space.name);
    emit("auto-rename-consumed");
  },
  { immediate: true },
);

/* ------------------------------------------------------------------ 移动空间 */

/**
 * 「移动到」菜单状态。
 *
 * 用固定定位的浮层而不是每行内联展开：左侧面板空间数量不定，
 * 内联展开会把列表项撑高、挤动后续文档。
 */
const moveMenu = ref<{ documentId: string; x: number; y: number }>({
  documentId: "",
  x: 0,
  y: 0,
});

/** 候选目标空间：排除文档当前所在空间（移到自己所在的组没有意义）。 */
const moveTargets = computed(() => {
  // 菜单已关闭（documentId 为空）时必须返回空：否则关闭瞬间会重新算出「全部空间」，
  // 浮层又冒出来关不掉。
  if (!moveMenu.value.documentId) return [];
  const currentSpaceId = props.tree.find((node) =>
    node.documents.some((doc) => doc.id === moveMenu.value.documentId),
  )?.space.id;
  return props.tree
    .map((node) => node.space)
    .filter((space) => space.id !== currentSpaceId);
});

function openMoveMenu(doc: DocumentMeta, event: Event) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  moveMenu.value = { documentId: doc.id, x: rect.left, y: rect.bottom + 4 };
  document.addEventListener("click", closeMoveMenu);
}

function closeMoveMenu() {
  moveMenu.value = { documentId: "", x: 0, y: 0 };
  document.removeEventListener("click", closeMoveMenu);
}

function pickMoveTarget(spaceId: string) {
  const documentId = moveMenu.value.documentId;
  closeMoveMenu();
  if (documentId) emit("move-document", documentId, spaceId);
}

onBeforeUnmount(() => document.removeEventListener("click", closeMoveMenu));

/**
 * 目录树根元素。
 *
 * 只用来「把选中行滚进可视区」：文档可能由首页「最近编辑」这类**跨空间**入口打开，
 * 要定位的行可能在可视区之外（空间多时尤其明显）。不引组件库、也不用 per-item ref，
 * 直接按 `.active` 找当前那一行即可 —— 同一时刻只会有一行是选中态。
 */
const treeRootRef = ref<HTMLElement | null>(null);

watch(
  () => props.activeDocumentId,
  (next, previous) => {
    // 切换文档时自动退出编辑态，避免输入框跟着文档「漂移」。
    if (previous !== next && editingKey.value.startsWith("doc:")) cancelEdit();
    if (previous === next || !next) return;
    /*
     * 等一帧再滚：目标行可能刚刚才因为「展开所属空间」被渲染出来（见父级 revealSpaceOf），
     * 此刻 DOM 里还没有它。`block: 'nearest'` 保证行本来就可见时不做任何滚动，
     * 避免用户点树上相邻两篇时列表来回跳。
     */
    void nextTick(() => {
      treeRootRef.value
        ?.querySelector(".doc-list-item.active")
        ?.scrollIntoView({ block: "nearest" });
    });
  },
);
</script>

<template>
  <aside ref="treeRootRef" class="doc-tree">
    <header class="doc-tree-head">
      <span class="doc-tree-title">{{ t("document.workspace") }}</span>
      <button
        type="button"
        class="doc-tree-head-btn"
        :title="t('document.newSpace')"
        :aria-label="t('document.newSpace')"
        @click="emit('create-space')"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 3.2v9.6M3.2 8h9.6" />
        </svg>
      </button>
    </header>

    <label class="doc-tree-search">
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <circle cx="7.2" cy="7.2" r="4.2" />
        <path d="m10.4 10.4 3 3" />
      </svg>
      <input
        v-model="search"
        type="search"
        :placeholder="t('document.searchPlaceholder')"
      />
    </label>

    <div class="doc-tree-body">
      <!--
        「加载中」只在**首次加载**（树里还没有任何数据）时展示：
        删除 / 重命名 / 移动后的刷新虽然也会把 loading 置为 true，但列表本身有内容，
        这时候再盖一行「加载中」只会打断视觉，看起来像列表被清空了。
      -->
      <p v-if="loading && !tree.length" class="doc-tree-hint">{{ t("common.loading") }}</p>
      <p v-else-if="!filteredTree.length" class="doc-tree-hint">
        {{ t("document.emptySpaces") }}
      </p>

      <section
        v-for="node in filteredTree"
        :key="node.space.id"
        class="doc-space"
      >
        <div
          class="doc-space-head"
          @click="emit('toggle-space', node.space.id)"
        >
          <button
            type="button"
            class="doc-space-toggle"
            :class="{ collapsed: collapsed.has(node.space.id) }"
            :aria-label="node.space.name"
            tabindex="-1"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M4.5 6.5 8 10l3.5-3.5" />
            </svg>
          </button>
          <svg
            class="doc-space-icon"
            viewBox="0 0 16 16"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M2.2 5.4A1.6 1.6 0 0 1 3.8 3.8h2.3l1.3 1.5h4.8a1.6 1.6 0 0 1 1.6 1.6v3.9a1.6 1.6 0 0 1-1.6 1.6H3.8a1.6 1.6 0 0 1-1.6-1.6Z"
            />
          </svg>
          <div class="doc-title-part">
            <input
              v-if="isEditing(`space:${node.space.id}`)"
              ref="nameInputRef"
              v-model="editingValue"
              class="doc-inline-input"
              @click.stop
              @keydown="onEditKeydown"
              @blur="commitEdit"
            />
            <span v-else class="doc-space-name" :title="node.space.name">{{
              node.space.name
            }}</span>
            <!-- 篇数徽标：分组行独有的「容器」信号，和下面的文档行一眼分开 -->
            <span
              v-if="!isEditing(`space:${node.space.id}`)"
              class="doc-space-count"
              :title="t('document.docCount', { count: node.documents.length })"
            >
              {{ node.documents.length }}
            </span>
          </div>
          <span class="doc-space-actions">
            <button
              type="button"
              class="doc-icon-btn"
              :title="t('document.newDocument')"
              :aria-label="t('document.newDocument')"
              @click.stop="emit('create-document', node.space.id)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M8 3.2v9.6M3.2 8h9.6" />
              </svg>
            </button>
            <button
              type="button"
              class="doc-icon-btn"
              :title="t('document.importDocument')"
              :aria-label="t('document.importDocument')"
              @click.stop="emit('import-document', node.space.id)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M8 2.6v7.2M5.2 7l2.8 2.8L10.8 7" />
                <path d="M3.2 12.4h9.6" />
              </svg>
            </button>
            <button
              type="button"
              class="doc-icon-btn"
              :title="t('document.renameSpace')"
              :aria-label="t('document.renameSpace')"
              @click.stop="startEdit(`space:${node.space.id}`, node.space.name)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="m10.6 3.4 2 2-6.4 6.4-2.5.5.5-2.5Z" />
              </svg>
            </button>
            <button
              type="button"
              class="doc-icon-btn doc-icon-btn-danger"
              :title="t('document.deleteSpace')"
              :aria-label="t('document.deleteSpace')"
              @click="confirmDeleteSpace(node, $event)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M3.8 4.6h8.4M6.4 4.6V3.4h3.2v1.2M5 4.6l.5 8h5l.5-8" />
              </svg>
            </button>
          </span>
        </div>

        <ul v-if="!collapsed.has(node.space.id)" class="doc-list">
          <li v-if="!node.documents.length" class="doc-list-empty">
            {{ t("document.emptyDocuments") }}
          </li>
          <li
            v-for="doc in node.documents"
            :key="doc.id"
            class="doc-list-item"
            :class="{ active: doc.id === activeDocumentId }"
            @click="emit('select-document', doc.id)"
          >
            <svg
              class="doc-file-icon"
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M4 2.4h5l3 3v8.2H4Z" />
              <path d="M9 2.6v3h2.9" />
            </svg>
            <input
              v-if="isEditing(`doc:${doc.id}`)"
              ref="nameInputRef"
              v-model="editingValue"
              class="doc-inline-input"
              @click.stop
              @keydown="onEditKeydown"
              @blur="commitEdit"
            />
            <!--
              空标题是**合法状态**（用户把标题整段删掉、打算稍后再补），不是数据缺失：
              这里只显示灰色占位提示，绝不把 `doc.title` 兜成「未命名文档」——
              兜了就等于替用户把标题写成那四个字（这条只改展示，改不到库里的真值）。
            -->
            <span
              v-else
              class="doc-list-name"
              :class="{ 'is-untitled': !doc.title.trim() }"
              :title="doc.title || t('document.untitled')"
            >
              {{ doc.title.trim() || t("document.untitled") }}
            </span>
            <span
              v-if="!isEditing(`doc:${doc.id}`) && pending.has(doc.id)"
              class="doc-list-state"
            >
              {{ t("document.saving") }}
            </span>
            <span class="doc-list-actions">
              <button
                v-if="tree.length > 1"
                type="button"
                class="doc-icon-btn"
                :title="t('document.moveToSpace')"
                :aria-label="t('document.moveToSpace')"
                @click.stop="openMoveMenu(doc, $event)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path
                    d="M2.2 5.4A1.6 1.6 0 0 1 3.8 3.8h2.3l1.3 1.5h4.8a1.6 1.6 0 0 1 1.6 1.6v3.9a1.6 1.6 0 0 1-1.6 1.6H3.8a1.6 1.6 0 0 1-1.6-1.6Z"
                  />
                  <path d="M10.2 7.2 11.6 8.6 10.2 10" />
                </svg>
              </button>
              <button
                type="button"
                class="doc-icon-btn"
                :title="t('document.renameDocument')"
                :aria-label="t('document.renameDocument')"
                @click.stop="startEdit(`doc:${doc.id}`, doc.title)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="m10.6 3.4 2 2-6.4 6.4-2.5.5.5-2.5Z" />
                </svg>
              </button>
              <button
                type="button"
                class="doc-icon-btn doc-icon-btn-danger"
                :title="t('document.deleteDocument')"
                :aria-label="t('document.deleteDocument')"
                @click="confirmDeleteDocument(doc, $event)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path
                    d="M3.8 4.6h8.4M6.4 4.6V3.4h3.2v1.2M5 4.6l.5 8h5l.5-8"
                  />
                </svg>
              </button>
            </span>
          </li>
        </ul>
      </section>

      <p
        v-if="filteredTree.length && !visibleDocumentCount && filter"
        class="doc-tree-hint"
      >
        {{ t("document.emptyDocuments") }}
      </p>
    </div>

    <!-- 「移动到其他办公空间」浮层：固定定位，避免撑高列表项 -->
    <Teleport to="body">
      <div
        v-if="moveTargets.length"
        class="doc-move-menu"
        :style="{ left: `${moveMenu.x}px`, top: `${moveMenu.y}px` }"
        @click.stop
      >
        <span class="doc-move-label">{{ t("document.moveToSpace") }}</span>
        <button
          v-for="space in moveTargets"
          :key="space.id"
          type="button"
          class="doc-move-item"
          @click="pickMoveTarget(space.id)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="M2.2 5.4A1.6 1.6 0 0 1 3.8 3.8h2.3l1.3 1.5h4.8a1.6 1.6 0 0 1 1.6 1.6v3.9a1.6 1.6 0 0 1-1.6 1.6H3.8a1.6 1.6 0 0 1-1.6-1.6Z"
            />
          </svg>
          <span>{{ space.name }}</span>
        </button>
      </div>
    </Teleport>
  </aside>
</template>

<style scoped>
.doc-tree {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--surface);
}

.doc-tree-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.85rem 0.9rem 0.5rem;
}

.doc-tree-title {
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.08em;
}

.doc-tree-head-btn,
.doc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border: none;
  border-radius: 0.45rem;
  background: transparent;
  color: var(--text-faint);
}

.doc-tree-head-btn:hover,
.doc-icon-btn:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-icon-btn-danger:hover {
  background: rgba(199, 91, 91, 0.14);
  color: var(--danger);
}

.doc-tree-head-btn svg,
.doc-icon-btn svg {
  width: 0.9rem;
  height: 0.9rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-tree-search {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 0.9rem 0.6rem;
  padding: 0.32rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.6rem;
  background: var(--bg-base);
}

.doc-tree-search svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.6;
  stroke-linecap: round;
}

.doc-tree-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
}

.doc-tree-search input:focus {
  outline: none;
}

.doc-tree-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* 左右只留一点点：分组块自己带内边距，这里再加宽会让「分组」看起来浮在面板中间、
     和上面搜索框的左右边缘对不上。 */
  padding: 0 0.3rem 1rem;
}

.doc-tree-hint {
  margin: 0.5rem 0.75rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.6;
}

/* 分组之间只拉开距离：每一组自己就是一个带边界的块，两侧描边 + 这段留白已经能断开。 */
.doc-space {
  margin-bottom: 0;
  /* 组内容整体内缩：左边留出的这条空档是「折叠箭头 + 前置图标」的层级栏，
     组内那条竖导线也落在它里面（与分组行左边框同一条竖线上）。 */
  padding: 0 0.55rem 0 1.1rem;
}

.doc-space + .doc-space {
  margin-top: 0.75rem;
}

/*
 * 分组行 = 整棵树里**唯一有边界的块**：1px 描边 + 浅底 + 0.75rem 圆角；
 * 文档行则是无底无边的列表项（见 .doc-list-item），两者一眼就能分开。
 *
 * 顶部那条描边就是「分段线」：首组不画（它上面是搜索框），从第二组起才出现。
 * 首组用 border-top: none（而不是透明色），这样「首组有没有顶部边框」量出来是 0 / 1。
 */
.doc-space-head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.3rem 0.4rem 0.3rem 0.5rem;
  border: 1px solid var(--border);
  border-top: none;
  border-radius: 0.75rem;
  background: rgba(184, 149, 106, 0.085);
}

.doc-space + .doc-space .doc-space-head {
  border-top: 1px solid var(--border);
}

.doc-space-head:hover {
  background: rgba(184, 149, 106, 0.14);
}

/*
 * 折叠箭头绝对定位在分组行左边框**之外**（分组左侧的层级栏里）：
 * 分组行内部的第一个元素因此是文件夹图标，两级缩进（分组 → 文档）才数得清。
 */
.doc-space-toggle {
  position: absolute;
  left: -1.1rem;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 0.95rem;
  height: 0.95rem;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  transition: transform var(--transition-fast);
}

.doc-space-toggle svg {
  width: 0.8rem;
  height: 0.8rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.doc-space-toggle.collapsed {
  transform: translateY(-50%) rotate(-90deg);
}

.doc-space-icon,
.doc-file-icon {
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.2;
  stroke-linejoin: round;
}

.doc-space-icon {
  width: 0.95rem;
  height: 0.95rem;
  /* 分组图标用「实心文件夹 + 主题色描边」，文档图标只用细描边灰纸：
     即使不看文字，两个图标的重量也不一样。 */
  fill: rgba(184, 149, 106, 0.18);
  stroke: var(--primary);
  stroke-width: 1.1;
}

.doc-file-icon {
  width: 0.85rem;
  height: 0.85rem;
  stroke-width: 1.3;
}

/* 分组标题比文档标题更深更重；文档标题压到次级灰。
   两处都保持 12px（不靠字号制造层级，字号一变整棵树的节奏就乱了）。 */
.doc-space-name,
.doc-list-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-space-name {
  color: var(--text);
  font-weight: 700;
}

.doc-list-name {
  color: var(--text-secondary);
  font-weight: 500;
}

/* 空标题时的占位：压到最淡一档，读起来像「还没填」而不是一个真叫「未命名文档」的文档 */
.doc-list-name.is-untitled {
  color: var(--text-faint);
  font-weight: 500;
}

.doc-title-part {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.doc-inline-input {
  flex: 1;
  min-width: 0;
  padding: 0.1rem 0.3rem;
  border: 1px solid var(--primary-ring);
  border-radius: 0.35rem;
  background: var(--surface-raised);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
}

.doc-inline-input:focus {
  outline: none;
}

/* 篇数徽标：分组行独有的元素；hover 时让位给操作按钮（见 :hover .doc-space-count）。 */
.doc-space-count {
  flex: 0 0 auto;
  min-width: 1.25rem;
  padding: 0 0.25rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--text-muted);
  font-size: var(--text-2xs);
  font-weight: 700;
  line-height: 1.5;
  text-align: center;
  margin-left: 5px;
}

.doc-space-actions,
.doc-list-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.1rem;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.doc-space-head:hover .doc-space-actions,
.doc-list-item:hover .doc-list-actions,
.doc-list-item.active .doc-list-actions {
  opacity: 1;
}

/* 悬浮分组行：篇数徽标让位给操作按钮（两者占同一块地方，标题不会被挤得跳一下）。
   用 display 而不是 opacity：真正腾出宽度，操作按钮不至于把标题压到 0。 */
.doc-space-head:hover .doc-space-count {
  display: none;
}

/*
 * 组内文档列表：左侧那 1px 是「竖导线」，把一组文档串起来表示它们属于上面的分组。
 * 导线**直接落在分组行左边框的正下方**（同一条竖线），这样「分组 → 文档」的
 * 两级缩进是数得清的：导线上方是分组块的边，导线右侧挂着一行行文档。
 */
.doc-list {
  margin: 0.05rem 0 0;
  padding: 0;
  border-left: 1px solid var(--border);
  list-style: none;
}

/* 导线在最后一个文档行的**中线处收尾**，不留一根秃线：
   用文档行自己的底色把中线**以下**的半截盖掉（+1px：中线本身还得留着，否则收尾
   会从上一个文档行的中线就开始，线在这行就断了）。 */
.doc-list li:last-child::before {
  content: "";
  position: absolute;
  left: -1px;
  /* top: calc(50% + 1px); */
  bottom: -1px;
  width: 2px;
  background: var(--surface);
}

.doc-list-empty {
  position: relative;
  padding: 0.25rem 0.4rem 0.35rem 1.7rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/* 文档行：无底、无描边（分组行才有），紧贴在导线右侧（行首左侧不留内边距）。 */
.doc-list-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-left: -1px;
  padding: 0.3rem 0.4rem 0.3rem 1.7rem;
  border-radius: 0 0.5rem 0.5rem 0;
  cursor: pointer;
}

.doc-list-item:hover {
  background: rgba(184, 149, 106, 0.14);
}

.doc-list-item.active {
  background: rgba(184, 149, 106, 0.2);
  /* 内描边：选中行的「实」和分组行的「框」不是同一种实（一个贴着行内沿，一个是容器边框）。 */
  /* box-shadow: inset 0 0 0 1px rgba(184, 149, 106, 0.4); */
}

.doc-list-item.active .doc-list-name {
  color: var(--text-heading);
  font-weight: 800;
}

/* 选中行的空标题仍要读作占位（否则和一篇真叫「未命名文档」的文档分不出来）。
   优先级必须压过上面那条 `.doc-list-item.active .doc-list-name`。 */
.doc-list-item.active .doc-list-name.is-untitled {
  color: var(--text-muted);
  font-weight: 500;
}

/* 选中的那一行要能盖住导线：在行内补一截 1px 竖线（与导线同色），
   否则行首圆角处会露出一小段导线。 */
.doc-list-item.active::after {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0;
  background: var(--border);
}

.doc-list-item.active .doc-file-icon {
  stroke: var(--primary-hover);
}

.doc-list-state {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: var(--text-xs);
}

/* 搜索框在深色 / 浅色下的原生清除按钮样式统一 */
.doc-tree-search input::-webkit-search-cancel-button {
  filter: grayscale(1);
}

/* 「移动到」浮层。Teleport 到 body 后仍带本组件的 scope 属性，故 scoped 样式照常生效。 */
.doc-move-menu {
  position: fixed;
  z-index: 400;
  display: flex;
  min-width: 11rem;
  max-height: 18rem;
  overflow-y: auto;
  padding: 0.3rem;
  flex-direction: column;
  gap: 0.1rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.7rem;
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.doc-move-label {
  padding: 0.15rem 0.4rem 0.25rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 800;
}

.doc-move-item {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  width: 100%;
  padding: 0.35rem 0.5rem;
  border: none;
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  text-align: left;
}

.doc-move-item:hover {
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.doc-move-item svg {
  width: 0.9rem;
  height: 0.9rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linejoin: round;
}

.doc-move-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

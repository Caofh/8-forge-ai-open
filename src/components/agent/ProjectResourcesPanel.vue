<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { bridge } from "@/bridge";
import { useToast } from "@/composables/useToast";
import ProjectFileViewerPanel from "@/components/agent/ProjectFileViewerPanel.vue";
import type { MessageAttachment, WorkspaceProject } from "@shared/agents/types";
import type { ProjectResourceMeta } from "@shared/agents/resource-types";

const props = defineProps<{ project: WorkspaceProject }>();
const toast = useToast();

const loading = ref(false);
const busy = ref(false);
const error = ref("");
const success = ref("");
const resourcesDir = ref("");
const resources = ref<ProjectResourceMeta[]>([]);
const query = ref("");
const editorOpen = ref(false);
const viewerOpen = ref(false);
const viewerResource = ref<ProjectResourceMeta | null>(null);
const viewerAttachment = ref<MessageAttachment | null>(null);
/** 当前查看资源的磁盘绝对路径（由主进程返回），用于在预览头部展示完整 path */
const viewerResourcePath = ref("");
const draftResourceId = ref<string | null>(null);
const draftName = ref("");
const draftDescription = ref("");
const draftContent = ref("");
const draftContentEditable = ref(false);

const filteredResources = computed(() => {
  const value = query.value.trim().toLowerCase();
  if (!value) return resources.value;
  return resources.value.filter((resource) =>
    `${resource.name}\n${resource.description}`.toLowerCase().includes(value),
  );
});

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024)
    return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function fileIcon(resource: ProjectResourceMeta) {
  const extension = resource.extension.toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "ico"].includes(extension))
    return "▧";
  if (["pdf"].includes(extension)) return "PDF";
  if (["zip", "rar", "7z", "tar", "gz"].includes(extension)) return "ZIP";
  if (
    ["json", "js", "ts", "tsx", "jsx", "vue", "html", "css"].includes(extension)
  )
    return "</>";
  if (["md", "txt", "doc", "docx"].includes(extension)) return "TXT";
  return "FILE";
}

async function loadResources() {
  loading.value = true;
  error.value = "";
  try {
    const [list, dir] = await Promise.all([
      bridge.agent.listProjectResources(props.project.id),
      bridge.agent.getProjectResourcesDir(props.project.id),
    ]);
    resources.value = list;
    resourcesDir.value = dir;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function openCreate() {
  draftResourceId.value = null;
  draftName.value = "未命名资源.md";
  draftDescription.value = "";
  draftContent.value = "";
  draftContentEditable.value = true;
  error.value = "";
  success.value = "";
  editorOpen.value = true;
}

async function openEdit(resource: ProjectResourceMeta) {
  busy.value = true;
  error.value = "";
  success.value = "";
  try {
    const detail = await bridge.agent.getProjectResource(props.project.id, resource.id);
    if (!detail) throw new Error("项目资源不存在");
    draftResourceId.value = detail.id;
    draftName.value = detail.name;
    draftDescription.value = detail.description;
    draftContent.value = detail.content ?? "";
    draftContentEditable.value = detail.contentEditable;
    editorOpen.value = true;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function importFile() {
  error.value = "";
  success.value = "";
  const sourcePath = await bridge.app.pickFile({
    defaultPath: props.project.rootPath,
  });
  if (!sourcePath) return;
  const name = sourcePath.split(/[\\/]/).pop() || "";
  busy.value = true;
  try {
    await bridge.agent.createProjectResource(props.project.id, {
      name,
      sourcePath,
    });
    toast.show(`已导入资源：${name}`, "success");
    await loadResources();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function openResource(resource: ProjectResourceMeta) {
  busy.value = true;
  error.value = "";
  success.value = "";
  try {
    const download = await bridge.agent.downloadProjectResource(
      props.project.id,
      resource.id,
    );
    if (!download) throw new Error("项目资源不存在");
    viewerResource.value = resource;
    viewerResourcePath.value = download.path;
    viewerAttachment.value = {
      id: resource.id,
      kind: "file",
      name: download.name,
      mimeType: download.mimeType,
      data: download.data,
      size: resource.size,
    };
    viewerOpen.value = true;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function downloadResource(resource: ProjectResourceMeta) {
  error.value = "";
  const targetDir = await bridge.app.pickDirectory(props.project.rootPath);
  if (!targetDir) return;

  busy.value = true;
  try {
    await bridge.agent.copyProjectResource(
      props.project.id,
      resource.id,
      targetDir,
    );
    toast.show(`已下载资源：${resource.name}`, "success");
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function saveResource() {
  const name = draftName.value.trim();
  if (!name) {
    error.value = "请输入资源文件名";
    return;
  }
  busy.value = true;
  error.value = "";
  success.value = "";
  try {
    if (draftResourceId.value) {
      await bridge.agent.updateProjectResource(props.project.id, {
        id: draftResourceId.value,
        name,
        description: draftDescription.value,
        ...(draftContentEditable.value ? { content: draftContent.value } : {}),
      });
      toast.show(`已保存资源：${name}`, "success");
    } else {
      await bridge.agent.createProjectResource(props.project.id, {
        name,
        description: draftDescription.value,
        content: draftContent.value,
      });
      toast.show(`已创建资源：${name}`, "success");
    }
    editorOpen.value = false;
    await loadResources();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function deleteResource(resource: ProjectResourceMeta) {
  if (!window.confirm(`确定删除项目资源“${resource.name}”吗？此操作不可撤销。`))
    return;
  busy.value = true;
  error.value = "";
  success.value = "";
  try {
    await bridge.agent.deleteProjectResource(props.project.id, resource.id);
    if (viewerResource.value?.id === resource.id) {
      viewerOpen.value = false;
      viewerResource.value = null;
      viewerAttachment.value = null;
      viewerResourcePath.value = "";
    }
    success.value = `已删除资源：${resource.name}`;
    await loadResources();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

watch(
  () => props.project.id,
  () => void loadResources(),
  { immediate: true },
);
</script>

<template>
  <div class="resources-panel">
    <div class="resources-intro">
      <div>
        <p>
          集中保存当前项目的重要文档、图片、配置和其他文件。资源按项目隔离，不会出现在其他项目中。
        </p>
        <div class="resources-path" :title="resourcesDir">
          {{ resourcesDir || "…" }}
        </div>
      </div>
      <div class="resources-create-actions">
        <button type="button" :disabled="busy" @click="importFile">
          导入文件
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="busy"
          @click="openCreate"
        >
          + 新建文本资源
        </button>
      </div>
    </div>

    <div v-if="error" class="resources-message error">{{ error }}</div>
    <div v-if="success" class="resources-message success">{{ success }}</div>

    <label class="resources-search">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          fill="currentColor"
          d="M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zm0 1a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm4.35 7.65-.7-.7 2.4-2.4.7.7-2.4 2.4z"
        />
      </svg>
      <input v-model="query" type="search" placeholder="搜索项目资源…" />
    </label>

    <div class="resources-list-head">
      <span>资源列表</span>
      <span>{{ filteredResources.length }} 个文件</span>
    </div>

    <div v-if="loading" class="resources-state">正在加载…</div>
    <div
      v-else-if="!filteredResources.length"
      class="resources-state resources-empty"
    >
      <div class="resources-empty-icon">◇</div>
      <strong>{{ query ? "没有匹配的资源" : "暂无项目资源" }}</strong>
      <span>{{
        query
          ? "尝试更换搜索关键词"
          : "导入文件或创建文本资源，沉淀项目的重要资料。"
      }}</span>
    </div>
    <div v-else class="resources-list">
      <div
        v-for="resource in filteredResources"
        :key="resource.id"
        class="resource-item"
        @dblclick="openResource(resource)"
      >
        <div
          class="resource-file-icon"
          :class="{ compact: fileIcon(resource).length > 2 }"
        >
          {{ fileIcon(resource) }}
        </div>
        <div class="resource-main">
          <strong>{{ resource.name }}</strong>
          <span v-if="resource.description" class="resource-description">{{ resource.description }}</span>
          <span
            >{{ formatSize(resource.size) }} · 更新于
            {{ formatDate(resource.updatedAt) }}</span
          >
        </div>
        <span class="resource-text-badge">{{ resource.contentEditable ? "正文可编辑" : "正文只读" }}</span>
        <button
          type="button"
          class="resource-action"
          :disabled="busy"
          @click="openEdit(resource)"
        >
          编辑
        </button>
        <button
          type="button"
          class="resource-action"
          :disabled="busy"
          @click="openResource(resource)"
        >
          查看
        </button>
        <button
          type="button"
          class="resource-action"
          :disabled="busy"
          @click="downloadResource(resource)"
        >
          下载
        </button>
        <button
          type="button"
          class="resource-action danger"
          :disabled="busy"
          @click="deleteResource(resource)"
        >
          删除
        </button>
      </div>
    </div>

    <Transition name="resource-editor-fade">
      <div
        v-if="editorOpen"
        class="resource-editor-overlay"
        @click.self="editorOpen = false"
      >
        <div class="resource-editor-modal" :class="{ 'resource-create-modal': !draftResourceId }">
          <header>
            <div>
              <h4>{{ draftResourceId ? "编辑项目资源" : "新建文本资源" }}</h4>
              <p>{{ draftResourceId ? "可修改资源名称和详细描述" : "创建一个项目内 Markdown 文档" }}</p>
            </div>
            <button
              type="button"
              class="resource-editor-close"
              @click="editorOpen = false"
            >
              ×
            </button>
          </header>
          <label class="resource-editor-field">
            <span>文件名</span>
            <input
              v-model="draftName"
              :disabled="busy"
              placeholder="例如：产品需求.md"
            />
          </label>
          <label class="resource-editor-field">
            <span>详细描述</span>
            <textarea
              v-model="draftDescription"
              :disabled="busy"
              rows="3"
              placeholder="描述这个资源的用途、内容或使用方式…"
            />
          </label>
          <label v-if="draftContentEditable" class="resource-editor-field resource-editor-content">
            <span>Markdown 内容</span>
            <textarea
              v-model="draftContent"
              :disabled="busy"
              placeholder="输入 Markdown 内容…"
            />
          </label>
          <div v-else-if="draftResourceId" class="resource-binary-tip">
            该资源不是应用内新建的 Markdown 文档，仅支持编辑名称和详细描述。
          </div>
          <footer>
            <button type="button" :disabled="busy" @click="editorOpen = false">
              关闭
            </button>
            <button
              type="button"
              class="btn-primary"
              :disabled="busy || !draftName.trim()"
              @click="saveResource"
            >
              {{ busy ? "保存中…" : draftResourceId ? "保存" : "创建" }}
            </button>
          </footer>
        </div>
      </div>
    </Transition>

    <Transition name="resource-viewer-fade">
      <div
        v-if="viewerOpen"
        class="resource-viewer-overlay"
        @click.self="viewerOpen = false"
      >
        <div class="resource-viewer-modal">
          <header class="resource-viewer-header">
            <div>
              <h4>{{ viewerResource?.name || "资源预览" }}</h4>
              <p v-if="viewerResource">
                {{ formatSize(viewerResource.size) }} · 仅查看
              </p>
            </div>
            <div class="resource-viewer-header-actions">
              <button
                v-if="viewerResource"
                type="button"
                class="resource-action"
                :disabled="busy"
                @click="downloadResource(viewerResource)"
              >
                下载
              </button>
              <button
                type="button"
                class="resource-editor-close"
                @click="viewerOpen = false"
              >
                ×
              </button>
            </div>
          </header>
          <ProjectFileViewerPanel
            :attachment="viewerAttachment"
            :hideButton="true"
            :enableHtmlBrowserOpen="true"
            :display-path="viewerResourcePath"
          />
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.resources-panel {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
}
.resources-intro {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.75rem;
}
.resources-intro p {
  margin: 0 0 0.3rem;
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.5;
}
.resources-path {
  max-width: 34rem;
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.resources-create-actions {
  display: flex;
  flex: 0 0 auto;
  gap: 0.45rem;
}
.resources-search {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  box-shadow: var(--shadow-inset-sm);
}
.resources-search svg {
  width: 0.95rem;
  color: var(--text-faint);
}
.resources-search input {
  flex: 1;
  border: 0;
  outline: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text);
}
.resources-list-head {
  display: flex;
  justify-content: space-between;
  margin: 0.7rem 0 0.45rem;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 600;
}
.resources-list-head span:last-child {
  color: var(--text-muted);
  font-weight: 500;
}
.resources-list {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  gap: 0.45rem;
  overflow-y: auto;
  padding-right: 0.15rem;
}
.resource-item {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
}
.resource-item:hover {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(248, 240, 230, 0.42);
}
.resource-file-icon {
  display: grid;
  place-items: center;
  width: 2.1rem;
  height: 2.1rem;
  flex: 0 0 auto;
  border-radius: 8px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 16px;
  font-weight: 700;
}
.resource-file-icon.compact {
  font-size: 8.5px;
  letter-spacing: -0.03em;
}
.resource-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.15rem;
}
.resource-main strong {
  overflow: hidden;
  color: var(--text);
  font-size: 13.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.resource-main span {
  color: var(--text-muted);
  font-size: 11px;
}
.resource-main .resource-description {
  overflow: hidden;
  color: var(--text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.resource-text-badge {
  padding: 0.15rem 0.35rem;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 10px;
}
.resource-action {
  padding: 0.3rem 0.48rem;
  border-color: transparent;
  background: transparent;
  box-shadow: none;
  color: var(--text-secondary);
  font-size: 11.5px;
}
.resource-action:hover {
  background: var(--primary-light);
  transform: none;
}
.resource-action.danger:hover {
  background: var(--danger-light);
  color: var(--danger);
}
.resources-state {
  flex: 1;
  padding: 2rem;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
}
.resources-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 0.35rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
}
.resources-empty-icon {
  color: var(--primary);
  font-size: 29px;
}
.resources-empty strong {
  color: var(--text-secondary);
}
.resources-empty span {
  font-size: 12px;
}
.resources-message {
  margin-bottom: 0.55rem;
  padding: 0.5rem 0.65rem;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
}
.resources-message.error {
  background: var(--danger-light);
  color: var(--danger);
}
.resources-message.success {
  border: 1px solid var(--success-border);
  background: var(--success-bg);
  color: var(--success-text);
}
.resource-editor-overlay {
  position: fixed;
  inset: 0;
  z-index: 132;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgba(58, 54, 50, 0.38);
  backdrop-filter: blur(3px);
}
.resource-editor-modal {
  display: flex;
  width: min(680px, 92vw);
  max-height: min(78vh, 720px);
  flex-direction: column;
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
}
.resource-create-modal {
  height: min(560px, 78vh);
}
.resource-editor-modal header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  margin-bottom: 0.75rem;
}
.resource-editor-modal h4 {
  margin: 0;
  color: var(--text);
  font-size: 16px;
}
.resource-editor-modal header p {
  margin: 0.2rem 0 0;
  color: var(--text-muted);
  font-size: 11.5px;
}
.resource-editor-close {
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: 20px;
}
.resource-editor-field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 0.7rem;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
}
.resource-editor-field input,
.resource-editor-field textarea {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
  padding: 5px 10px;
}
.resource-editor-content {
  flex: 1;
  min-height: 0;
}
.resource-editor-content textarea {
  /* min-height: 18rem; */
  flex: 1;
  resize: vertical;
  padding: 0.7rem;
  font-family: var(--font-mono, monospace);
  font-size: 12.5px;
  line-height: 1.55;
}
.resource-binary-tip {
  min-height: 10rem;
  padding: 1rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.6;
}
.resource-editor-modal footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
}
.resource-viewer-overlay {
  position: fixed;
  inset: 0;
  z-index: 133;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgba(58, 54, 50, 0.42);
  backdrop-filter: blur(3px);
}
.resource-viewer-modal {
  display: flex;
  width: min(980px, 94vw);
  height: min(760px, 86vh);
  min-height: 0;
  flex-direction: column;
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}
.resource-viewer-header {
  display: flex;
  flex: 0 0 auto;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.75rem;
}
.resource-viewer-header h4 {
  margin: 0;
  overflow: hidden;
  color: var(--text);
  font-size: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.resource-viewer-header p {
  margin: 0.2rem 0 0;
  color: var(--text-muted);
  font-size: 11.5px;
}
.resource-viewer-header-actions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}
.resource-viewer-modal :deep(.file-viewer-panel) {
  min-height: 0;
}
.resource-viewer-fade-enter-active,
.resource-viewer-fade-leave-active {
  transition: opacity 0.18s ease;
}
.resource-viewer-fade-enter-from,
.resource-viewer-fade-leave-to {
  opacity: 0;
}
.resource-editor-fade-enter-active,
.resource-editor-fade-leave-active {
  transition: opacity 0.18s ease;
}
.resource-editor-fade-enter-from,
.resource-editor-fade-leave-to {
  opacity: 0;
}
</style>

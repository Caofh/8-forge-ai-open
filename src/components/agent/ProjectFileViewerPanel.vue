<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import type { MessageAttachment } from "@shared/agents/types";
import { OpenFileViewer } from "@open-file-viewer/vue";
import {
  archivePlugin,
  assetPlugin,
  audioPlugin,
  drawingPlugin,
  emailPlugin,
  epubPlugin,
  fallbackPlugin,
  gisPlugin,
  imagePlugin,
  model3dPlugin,
  officePlugin,
  ofdPlugin,
  pdfPlugin,
  textPlugin,
  videoPlugin,
  xmindPlugin,
  xpsPlugin,
  type PreviewFile,
  type PreviewPlugin,
} from "@open-file-viewer/core";
import "@open-file-viewer/core/style.css";
import pdfWorkerSrc from "pdfjs-dist/build/pdf.worker.mjs?url";

const props = defineProps<{
  attachment?: MessageAttachment | null;
  hideButton?: boolean;
  enableHtmlBrowserOpen?: boolean;
  rootPath?: string;
  filePath?: string;
  /** 仅用于展示的当前文件完整磁盘路径（如项目资源预览的绝对路径） */
  displayPath?: string;
}>();

const { locale, t } = useI18n({ useScope: "global" });

const fileInput = ref<HTMLInputElement | null>(null);
const files = ref<File[]>([]);
const activeFile = ref<PreviewFile | null>(null);
const viewerKey = ref(0);
const dragging = ref(false);
const openingHtmlInBrowser = ref(false);
const error = ref("");

const plugins: PreviewPlugin[] = [
  imagePlugin(),
  videoPlugin(),
  audioPlugin(),
  textPlugin(),
  pdfPlugin({ workerSrc: pdfWorkerSrc }),
  officePlugin(),
  epubPlugin(),
  xpsPlugin(),
  ofdPlugin(),
  archivePlugin(),
  emailPlugin(),
  drawingPlugin(),
  xmindPlugin(),
  model3dPlugin(),
  gisPlugin(),
  assetPlugin(),
  fallbackPlugin(),
];

const viewerLocale = computed(() => locale.value === "zh-CN" ? "zh-CN" : "en-US");
const currentName = computed(() => activeFile.value?.name || files.value[0]?.name || "");
const currentSize = computed(() => activeFile.value?.size ?? files.value[0]?.size ?? 0);
/** 预览头部展示的完整磁盘路径；未传入时保持原有紧凑头部 */
const displayPathText = computed(() => props.displayPath?.trim() || "");
const currentFileIsHtml = computed(() => /\.html$/i.test(currentName.value));
const fileCountLabel = computed(() => t("agent.fileViewerFileCount", { count: files.value.length }));

function formatFileSize(bytes: number) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unitIndex);
  return `${value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

function openFilePicker() {
  fileInput.value?.click();
}

async function openCurrentHtmlInBrowser() {
  if (!currentFileIsHtml.value || openingHtmlInBrowser.value) return;

  // Agent 侧打开的工作区文件会把原始路径挂在 attachment 上；
  // props.filePath 主要用于 sidebar_control 直接传入 path 的场景。
  const filePath = props.filePath?.trim() || props.attachment?.filePath?.trim() || "";
  const rootPath = props.rootPath?.trim() || props.attachment?.rootPath?.trim() || "";
  if (!filePath && !currentName.value.trim()) {
    error.value = "当前 HTML 文件没有可识别的文件名";
    return;
  }

  openingHtmlInBrowser.value = true;
  error.value = "";
  try {
    await bridge.app.openHtmlFile({
      rootPath,
      filePath,
      name: currentName.value,
    });
  } catch (value) {
    error.value = value instanceof Error ? value.message : String(value);
  } finally {
    openingHtmlInBrowser.value = false;
  }
}

function setFiles(nextFiles: File[]) {
  if (!nextFiles.length) return;
  files.value = nextFiles;
  activeFile.value = null;
  error.value = "";
  viewerKey.value += 1;
}

function attachmentToFile(attachment: MessageAttachment) {
  if (attachment.textContent !== undefined && !attachment.data) {
    return new File([attachment.textContent], attachment.name, {
      type: attachment.mimeType || "text/plain",
    });
  }

  const binary = atob(attachment.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new File([bytes], attachment.name, {
    type: attachment.mimeType || "application/octet-stream",
  });
}

watch(
  () => props.attachment,
  (attachment) => {
    if (!attachment) return;
    try {
      setFiles([attachmentToFile(attachment)]);
    } catch (value) {
      error.value = value instanceof Error ? value.message : String(value);
    }
  },
  { immediate: true },
);

function handleFileInput(event: Event) {
  const input = event.target as HTMLInputElement;
  setFiles(Array.from(input.files ?? []));
  input.value = "";
}

function handleDragLeave(event: DragEvent) {
  const panel = event.currentTarget as HTMLElement;
  const nextTarget = event.relatedTarget as Node | null;
  if (!nextTarget || !panel.contains(nextTarget)) dragging.value = false;
}

function handleDrop(event: DragEvent) {
  dragging.value = false;
  setFiles(Array.from(event.dataTransfer?.files ?? []));
}

function clearFiles() {
  files.value = [];
  activeFile.value = null;
  error.value = "";
  viewerKey.value += 1;
}

function handleLoad(file: unknown) {
  activeFile.value = file as PreviewFile;
  error.value = "";
}

function handleError(value: Error) {
  error.value = value.message || t("agent.fileViewerLoadError");
}
</script>

<template>
  <section
    class="file-viewer-panel"
    :class="{ dragging }"
    @dragenter.prevent="dragging = true"
    @dragover.prevent="dragging = true"
    @dragleave="handleDragLeave"
    @drop.prevent="handleDrop"
  >
    <input
      ref="fileInput"
      class="file-viewer-input"
      type="file"
      multiple
      @change="handleFileInput"
    />

    <template v-if="files.length">
      <header class="file-viewer-header">
        <div class="file-viewer-current">
          <span class="file-viewer-file-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20">
              <path d="M5 2.5h6.2L15.5 7v10.5H5V2.5Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
              <path d="M11 2.8V7h4.1" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
              <path d="M7.5 10h5M7.5 12.8h5" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
            </svg>
          </span>
          <span class="file-viewer-file-meta">
            <strong :title="currentName">{{ currentName }}</strong>
            <small>{{ formatFileSize(currentSize) }} · {{ fileCountLabel }}</small>
            <small
              v-if="displayPathText"
              class="file-viewer-file-path"
              :title="displayPathText"
            >{{ displayPathText }}</small>
          </span>
        </div>
        <div class="file-viewer-actions">
          <button
            v-if="enableHtmlBrowserOpen && currentFileIsHtml"
            type="button"
            class="file-viewer-browser-button"
            :title="t('agent.fileViewerOpenInBrowser')"
            :aria-label="t('agent.fileViewerOpenInBrowser')"
            :disabled="openingHtmlInBrowser"
            @click="openCurrentHtmlInBrowser"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.35" />
              <path d="M3.4 10h13.2M10 3c2 1.9 3 4.2 3 7s-1 5.1-3 7c-2-1.9-3-4.2-3-7s1-5.1 3-7Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ t('agent.fileViewerOpenInBrowser') }}</span>
          </button>
          <template v-if="!hideButton">
            <button type="button" :title="t('agent.fileViewerChooseFiles')" :aria-label="t('agent.fileViewerChooseFiles')" @click="openFilePicker">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M3 5.5h5l1.4 1.7H17v8.3H3v-10Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                <path d="M10 9v4M8 11h4" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              </svg>
            </button>
            <button type="button" :title="t('agent.fileViewerClear')" :aria-label="t('agent.fileViewerClear')" @click="clearFiles">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M6.2 6.4v9.1h7.6V6.4M4.8 5h10.4M8 5V3.5h4V5" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </template>
        </div>
      </header>

      <p v-if="error" class="file-viewer-error">{{ error }}</p>
      <div class="file-viewer-stage">
        <OpenFileViewer
          :key="viewerKey"
          :files="files"
          width="100%"
          height="100%"
          fit="contain"
          :toolbar="true"
          theme="light"
          :locale="viewerLocale"
          :plugins="plugins"
          @load="handleLoad"
          @error="handleError"
        />
      </div>
    </template>

    <button v-else type="button" class="file-viewer-empty" @click="openFilePicker">
      <span class="file-viewer-empty-icon" aria-hidden="true">
        <svg viewBox="0 0 28 28">
          <path d="M7 3.5h9l5 5v16H7v-21Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
          <path d="M16 3.8v5h4.7M14 19V11.5M10.8 14.6 14 11.4l3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
      <strong>{{ t("agent.fileViewerEmptyTitle") }}</strong>
      <span>{{ t("agent.fileViewerEmptyDesc") }}</span>
      <small>{{ t("agent.fileViewerFormats") }}</small>
    </button>

    <div v-if="dragging" class="file-viewer-drop-overlay">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 16V4M7.5 8.5 12 4l4.5 4.5M4 14.5v4.2c0 .7.6 1.3 1.3 1.3h13.4c.7 0 1.3-.6 1.3-1.3v-4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <strong>{{ t("agent.fileViewerDropTitle") }}</strong>
    </div>
  </section>
</template>

<style scoped>
.file-viewer-panel {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  overflow: hidden;
}

.file-viewer-input {
  position: fixed;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.file-viewer-header {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  min-height: 2.7rem;
  padding: 0.35rem 0.45rem 0.35rem 0.6rem;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--surface-raised);
}

.file-viewer-current {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.file-viewer-file-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  border-radius: 7px;
  background: rgba(74, 120, 91, 0.12);
  color: #47775a;
}

.file-viewer-file-icon svg {
  width: 1.15rem;
  height: 1.15rem;
}

.file-viewer-file-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.08rem;
}

.file-viewer-file-meta strong {
  overflow: hidden;
  color: var(--text);
  font-size: 12.5px;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-viewer-file-meta small {
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.2;
}

.file-viewer-file-path {
  max-width: 100%;
  color: var(--text-faint);
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  line-height: 1.35;
  word-break: break-all;
  user-select: text;
  cursor: text;
}

.file-viewer-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.22rem;
}

.file-viewer-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.85rem;
  height: 1.85rem;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.file-viewer-actions button:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

.file-viewer-actions .file-viewer-browser-button {
  width: auto;
  padding: 0 0.62rem;
  gap: 0.3rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  background: rgba(255, 255, 255, 0.82);
  color: var(--primary-hover);
  font-size: 11px;
  font-weight: 800;
  white-space: nowrap;
}

.file-viewer-actions svg {
  width: 1rem;
  height: 1rem;
}

.file-viewer-error {
  flex: 0 0 auto;
  margin: 0;
  padding: 0.45rem 0.6rem;
  border: 1px solid rgba(199, 91, 91, 0.2);
  border-radius: 7px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 11.5px;
  line-height: 1.4;
}

.file-viewer-stage {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: #fff;
}

.file-viewer-stage :deep(> div),
.file-viewer-stage :deep(.ofv-root) {
  width: 100% !important;
  height: 100% !important;
}

.file-viewer-stage :deep(.ofv-root) {
  border: 0;
  border-radius: 0;
}

.file-viewer-stage :deep(.ofv-toolbar) {
  min-height: 2.7rem;
  padding: 0.35rem 0.45rem;
  border-radius: 0;
  border-color: var(--border);
  background: #fbfbfa;
}

.file-viewer-stage :deep(.ofv-toolbar button) {
  border-radius: 6px;
}

/**
 * 压缩包文件列表条目（如 zip 内的 __MACOSX/xxx/_config）字号收小到 10px。
 * 库内 `.ofv-archive-item` 写的是 `font-size: 13px` 又被后面的 `font: inherit` 覆盖，
 * 最终落到宿主按钮的 var(--text-base)，所以这里显式给出字号。
 */
.file-viewer-stage :deep(.ofv-archive-item) {
  font-size: 10px;
}

.file-viewer-empty {
  flex: 1;
  min-width: 0;
  min-height: 15rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  padding: 1.5rem;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.52);
  color: var(--text-secondary);
  box-shadow: none;
  text-align: center;
}

.file-viewer-empty:hover {
  border-color: #649071;
  background: rgba(244, 249, 245, 0.86);
  transform: none;
}

.file-viewer-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3.3rem;
  height: 3.3rem;
  margin-bottom: 0.3rem;
  border-radius: 8px;
  background: rgba(74, 120, 91, 0.12);
  color: #47775a;
}

.file-viewer-empty-icon svg {
  width: 1.9rem;
  height: 1.9rem;
}

.file-viewer-empty strong {
  color: var(--text);
  font-size: 14.5px;
  line-height: 1.3;
}

.file-viewer-empty > span:not(.file-viewer-empty-icon) {
  color: var(--text-secondary);
  font-size: 12.5px;
  line-height: 1.45;
}

.file-viewer-empty small {
  max-width: 26rem;
  margin-top: 0.3rem;
  color: var(--text-faint);
  font-size: 11px;
  line-height: 1.5;
}

.file-viewer-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.65rem;
  border: 2px solid #649071;
  border-radius: 8px;
  background: rgba(244, 249, 245, 0.94);
  color: #3f6d50;
  pointer-events: none;
}

.file-viewer-drop-overlay svg {
  width: 2.2rem;
  height: 2.2rem;
}

.file-viewer-drop-overlay strong {
  font-size: 14.5px;
}
</style>

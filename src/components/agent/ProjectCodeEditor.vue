<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import MonacoEditor from "monaco-editor-vue3";
import { bridge } from "@/bridge";
import {
  isAbsolutePathLike,
  stripLeadingSlash,
  toRelativePath,
} from "@/utils/path-compat";
import type { AppWorkspaceDirectoryEntry } from "@shared/bridge/ipc";
import type { BuiltinCodeEditorTarget } from "@/composables/useBuiltinCodeEditor";

interface CodeEditorEntry extends AppWorkspaceDirectoryEntry {}

type MonacoEditorInstance = {
  editor?: {
    getValue?: () => string;
    setValue?: (value: string) => void;
    layout?: () => void;
    focus?: () => void;
    updateOptions?: (options: Record<string, unknown>) => void;
    onDidChangeModelContent?: (listener: () => void) => { dispose: () => void };
    onDidBlurEditorWidget?: (listener: () => void) => { dispose: () => void };
    getModel?: () => {
      getLanguageId?: () => string;
      getLineCount?: () => number;
    } | null;
    revealLineInCenter?: (lineNumber: number) => void;
    setPosition?: (position: { lineNumber: number; column: number }) => void;
  };
};

const props = defineProps<{
  rootPath: string;
  openTarget?: BuiltinCodeEditorTarget | null;
}>();

const { t } = useI18n({ useScope: "global" });

// 目录导航状态
const currentRelativePath = ref("");
const entries = ref<CodeEditorEntry[]>([]);
const directoryLoading = ref(false);
const directoryError = ref("");

// 文件内容状态
const selectedFile = ref<{ path: string; name: string; size: number } | null>(
  null,
);
const fileContent = ref("");
const fileLoading = ref(false);
const fileError = ref("");
const dirty = ref(false);
const saving = ref(false);
const savedFlash = ref(false);

// 目录历史栈（用于返回上一级）
const directoryStack = ref<string[]>([]);

// 待定位目标文件路径（从 openTarget 消费的根相对路径），用于打开后定位左侧树 / 右侧行
const pendingOpenPath = ref("");
const pendingOpenLine = ref<number | null>(null);
const consumedOpenFilePath = ref("");
const treeListRef = ref<HTMLElement | null>(null);
const panelEl = ref<HTMLElement | null>(null);

// 左侧文件树宽度（可拖拽，类 VSCode 分隔条）
const TREE_WIDTH_DEFAULT = 224;
const TREE_WIDTH_MIN = 168;
const TREE_WIDTH_MAX = 480;
const TREE_WIDTH_STORAGE_KEY = "8-forge-ai-code-editor-tree-width";
const treeWidth = ref(TREE_WIDTH_DEFAULT);
let stopTreeResize: (() => void) | null = null;

function clampTreeWidth(width: number) {
  const panel = panelEl.value;
  const panelMax = panel
    ? panel.getBoundingClientRect().width - 340
    : TREE_WIDTH_MAX;
  const max = Math.max(TREE_WIDTH_MIN, Math.min(TREE_WIDTH_MAX, panelMax));
  return Math.min(max, Math.max(TREE_WIDTH_MIN, width));
}

function loadStoredTreeWidth() {
  try {
    const raw = localStorage.getItem(TREE_WIDTH_STORAGE_KEY);
    const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
    if (Number.isFinite(parsed)) return clampTreeWidth(parsed);
  } catch {
    /* ignore */
  }
  return TREE_WIDTH_DEFAULT;
}

function persistStoredTreeWidth(width: number) {
  try {
    localStorage.setItem(TREE_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    /* ignore */
  }
}

function startTreeResize(event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  stopTreeResize?.();

  const startX = event.clientX;
  const startWidth = treeWidth.value;

  function onMove(moveEvent: MouseEvent) {
    const next = startWidth + (moveEvent.clientX - startX);
    treeWidth.value = clampTreeWidth(next);
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    stopTreeResize = null;
  }

  function onUp() {
    persistStoredTreeWidth(treeWidth.value);
    cleanup();
  }

  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  stopTreeResize = cleanup;
}

// 当前目录绝对路径展示
const currentDirectoryLabel = computed(() => {
  if (!currentRelativePath.value) return "";
  return (
    currentRelativePath.value.split("/").pop() ?? currentRelativePath.value
  );
});

const editorRef = ref<MonacoEditorInstance | null>(null);
const editorValue = ref("");

// 直接持有 Monaco 底层 editor 实例（onEditorDidMount 时写入），用于可靠的行定位
const rawEditor = ref<NonNullable<MonacoEditorInstance["editor"]> | null>(null);

// 稳定的编辑器配置对象。避免模板内联对象字面量每次渲染新建引用，
// 触发 monaco-editor-vue3 反复 updateOptions 导致的抖动/死循环。
const EDITOR_OPTIONS: Record<string, unknown> = {
  minimap: { enabled: false },
  fontSize: 13,
  wordWrap: "on",
  automaticLayout: true,
  tabSize: 2,
  readOnly: false,
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  renderLineHighlight: "line",
  padding: { top: 8, bottom: 8 },
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
};

function languageForPath(name: string) {
  if (name.indexOf(".") === -1) return "plaintext";
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    jsonc: "json",
    css: "css",
    scss: "scss",
    less: "less",
    html: "html",
    htm: "html",
    vue: "html",
    svelte: "html",
    md: "markdown",
    markdown: "markdown",
    py: "python",
    go: "go",
    rs: "rust",
    java: "java",
    c: "c",
    h: "c",
    cpp: "cpp",
    cc: "cpp",
    cs: "csharp",
    sh: "shell",
    bash: "shell",
    zsh: "shell",
    yml: "yaml",
    yaml: "yaml",
    xml: "xml",
    sql: "sql",
    php: "php",
    rb: "ruby",
    kt: "kotlin",
    swift: "swift",
    toml: "toml",
    txt: "plaintext",
    log: "plaintext",
    gitignore: "plaintext",
    env: "plaintext",
    ini: "ini",
    conf: "ini",
    cfg: "ini",
    editorconfig: "ini",
  };
  return map[ext] ?? "plaintext";
}

function isTextPath(name: string) {
  // 无点号的文件名（LICENSE、README、Makefile、Dockerfile、CHANGELOG 等）一律视为文本
  if (name.indexOf(".") === -1) return true;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  // 明确的二进制 / 非文本扩展名黑名单，其余一律放行（允许查看与编辑）
  const binaryExts = new Set([
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "bmp",
    "ico",
    "avif",
    "tiff",
    "mp4",
    "mov",
    "avi",
    "mkv",
    "webm",
    "mp3",
    "wav",
    "ogg",
    "flac",
    "m4a",
    "zip",
    "tar",
    "gz",
    "rar",
    "7z",
    "bz2",
    "xz",
    "pdf",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "exe",
    "dll",
    "so",
    "dylib",
    "a",
    "o",
    "obj",
    "wasm",
    "bin",
    "dat",
    "ttf",
    "otf",
    "woff",
    "woff2",
    "eot",
    "class",
    "jar",
    "pyc",
    "pyd",
  ]);
  return !binaryExts.has(ext);
}

async function loadDirectory(relativePath = "") {
  directoryLoading.value = true;
  directoryError.value = "";
  try {
    const result = await bridge.app.listWorkspaceDirectory({
      rootPath: props.rootPath,
      relativePath,
    });
    entries.value = result.items;
    currentRelativePath.value = result.relativePath;
  } catch (e) {
    directoryError.value = e instanceof Error ? e.message : String(e);
    entries.value = [];
  } finally {
    directoryLoading.value = false;
  }
}

function enterDirectory(entry: CodeEditorEntry) {
  if (!entry.isDirectory) return;
  directoryStack.value.push(currentRelativePath.value);
  const next = currentRelativePath.value
    ? `${currentRelativePath.value}/${entry.name}`
    : entry.name;
  void loadDirectory(next);
}

function goBackDirectory() {
  const prev = directoryStack.value.pop();
  if (prev === undefined) {
    void loadDirectory("");
    return;
  }
  void loadDirectory(prev);
}

async function openFile(entry: CodeEditorEntry, line?: number | null) {
  if (entry.isDirectory) return;
  if (!isTextPath(entry.name)) {
    fileError.value = `暂不支持解析该文件类型：${entry.name}`;
    selectedFile.value = null;
    return;
  }
  fileLoading.value = true;
  fileError.value = "";
  try {
    const relativePath = entry.absolutePath
      ? pathFromAbsolute(entry.absolutePath)
      : entry.name;
    const result = await bridge.app.readWorkspaceFileText({
      rootPath: props.rootPath,
      relativePath,
    });
    if (!result.ok) {
      fileError.value = result.error || "读取文件失败";
      selectedFile.value = null;
      return;
    }
    selectedFile.value = {
      path: result.relativePath,
      name: entry.name,
      size: result.size,
    };
    consumedOpenFilePath.value = relativePath;
    fileContent.value = result.content;
    editorValue.value = result.content;
    dirty.value = false;
    pendingOpenLine.value = line ?? null;
    await nextTick();
    scrollActiveTreeItemIntoView();
    // requestAnimationFrame(() => {
    //   editorRef.value?.editor?.layout?.();
    //   // 打开文件后只需保证编辑器完成一次布局，行定位交给 onEditorDidMount / watch 单次触发即可
    //   revealTargetLine();
    // });
  } catch (e) {
    fileError.value = e instanceof Error ? e.message : String(e);
    selectedFile.value = null;
  } finally {
    fileLoading.value = false;
  }
}

// 定位到指定行：按帧自旋重试，直到编辑器与文件内容都就绪后一次性定位。
// 防死循环由 openTarget 的 lastConsumedOpenTargetKey 引用稳定性守卫 + 稳定的
// EDITOR_OPTIONS 常量保证；此处不再使用会阻塞重试的 revealRunning 锁。
// let revealRetry = 0;
// function revealTargetLine() {
//   const line = pendingOpenLine.value;
//   if (!line || line <= 0) return;

//   const editor = rawEditor.value;

//   // 编辑器尚未挂载完成（首次打开时 Monaco 异步挂载，rawEditor 可能为空）
//   if (!editor) {
//     if (revealRetry < 80) {
//       revealRetry += 1;
//       requestAnimationFrame(revealTargetLine);
//     } else {
//       revealRetry = 0;
//       pendingOpenLine.value = null;
//     }
//     return;
//   }

//   // 编辑器已就绪，重置重试计数；再等一帧让 Monaco 完成布局/模型绑定
//   revealRetry = 0;
//   requestAnimationFrame(() => {
//     const model = editor.getModel?.() ?? null;
//     const lineCount = model?.getLineCount?.() ?? 0;
//     const hasContent = lineCount > 0;
//     const inRange = line <= lineCount;

//     if (hasContent && inRange) {
//       editor.revealLineInCenter?.(line);
//       editor.setPosition?.({ lineNumber: line, column: 1 });
//       // 关键：成功定位后立即清空 pendingOpenLine，避免再次触发
//       pendingOpenLine.value = null;
//     } else if (!hasContent && revealRetry < 80) {
//       // 文件内容尚未绑定到模型，继续按帧等待
//       revealRetry += 1;
//       requestAnimationFrame(revealTargetLine);
//     } else {
//       pendingOpenLine.value = null;
//     }
//   });
// }

// 让左侧文件树中当前打开（active）的文件滚动到容器中部附近
function scrollActiveTreeItemIntoView() {
  const list = treeListRef.value;
  if (!list) return;
  const active = Array.from(
    list.querySelectorAll<HTMLElement>(".code-editor-tree-item.active"),
  )?.[0];
  if (!active) return;
  const listRect = list.getBoundingClientRect();
  const itemRect = active.getBoundingClientRect();
  const offset = itemRect.top - listRect.top; // 当前项顶部相对容器的偏移
  // 居中所需偏移：让目标项顶部对齐到 (容器高 - 项高)/2，即容器竖直中线
  const targetTop = (list.clientHeight - active.offsetHeight) / 2;
  list.scrollTop += offset - targetTop;
}

// 根据根相对路径打开文件（用于外部 openTarget 消费），并按目录逐层定位
async function openFileByPath(relativePath: string, line?: number | null) {
  const clean = relativePath.replace(/^\/+/, "");
  if (!clean) return;
  const segments = clean.split("/");
  const fileName = segments.pop() ?? "";
  const dirs = segments;
  // 进入目录层级
  if (dirs.length) {
    await enterDirectoryByPath(dirs);
  } else {
    await loadDirectory("");
  }
  const entry = entries.value.find((e) => e.name === fileName);
  if (entry) {
    await openFile(entry, line);
  }
}

// 逐层进入目录（用于定位文件路径）
async function enterDirectoryByPath(dirs: string[]) {
  await loadDirectory("");
  for (const dir of dirs) {
    const entry = entries.value.find((e) => e.name === dir && e.isDirectory);
    if (entry) {
      directoryStack.value.push(currentRelativePath.value);
      const next = currentRelativePath.value
        ? `${currentRelativePath.value}/${dir}`
        : dir;
      await loadDirectory(next);
    } else {
      // 目录不存在时中断
      break;
    }
  }
}

function pathFromAbsolute(absolutePath: string) {
  // Windows 绝对路径是 `C:\...`：不能只替换 `/`，也不能用 startsWith('/') 判绝对路径。
  return toRelativePath(props.rootPath, absolutePath);
}

async function refreshCurrentDirectory() {
  await loadDirectory(currentRelativePath.value);
}

function onChange(v: string) {
  editorValue.value = v;
  if (v !== fileContent.value) dirty.value = true;
}

async function saveFile() {
  if (!selectedFile.value || !dirty.value || saving.value) return;
  saving.value = true;
  fileError.value = "";
  try {
    const result = await bridge.app.writeWorkspaceFileText({
      rootPath: props.rootPath,
      relativePath: selectedFile.value.path,
      content: editorValue.value,
    });
    if (!result.ok) {
      fileError.value = result.error || "保存失败";
      return;
    }
    fileContent.value = editorValue.value;
    dirty.value = false;
    savedFlash.value = true;
    window.setTimeout(() => {
      savedFlash.value = false;
    }, 1600);
  } catch (e) {
    fileError.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}

function onEditorDidMount(editor: any) {
  rawEditor.value = editor;
  editor.updateOptions?.({ readOnly: false });
  editor.onDidChangeModelContent?.(() => {
    const v = editor.getValue?.() ?? "";
    editorValue.value = v;
    if (v !== fileContent.value) dirty.value = true;
  });
  requestAnimationFrame(() => {
    editor.layout?.();

    console.log('editor', editor)
    console.log('editorRef', editorRef)

    // 等待布局完成后定位
    setTimeout(() => {
      editor.layout();

      // 获取模型总行数，安全定位
      const model = editor.getModel();
      const line: any = pendingOpenLine.value;
      if (model) {
        const totalLines = model.getLineCount();
        const targetLine = Math.min(line, totalLines);
        editor.setPosition({ lineNumber: targetLine, column: 1 });
        editor.revealLineInCenter(targetLine);
        editor.focus();
      }
    }, 300);
    
    // 编辑器就绪后补做一次行定位
    // revealTargetLine();
  });
}

async function handleKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    await saveFile();
  }
}

// 文件右键菜单状态
const treeContextMenu = ref<{
  visible: boolean;
  x: number;
  y: number;
  entry: CodeEditorEntry | null;
}>({
  visible: false,
  x: 0,
  y: 0,
  entry: null,
});

// 打开外部编辑器（VS Code / Cursor）
async function openFileInExternalEditor(
  entry: CodeEditorEntry,
  app: "vscode" | "cursor",
) {
  if (!entry || entry.isDirectory) return;
  hideTreeContextMenu();
  try {
    const relativePath = entry.absolutePath
      ? pathFromAbsolute(entry.absolutePath)
      : entry.name;
    await bridge.app.openFilePath({
      rootPath: props.rootPath,
      filePath: relativePath,
      app,
    });
  } catch (e) {
    fileError.value = e instanceof Error ? e.message : String(e);
  }
}

// 打开右键菜单（仅对文件生效）
function showTreeContextMenu(event: MouseEvent, entry: CodeEditorEntry) {
  if (entry.isDirectory) return;
  event.preventDefault();
  event.stopPropagation();
  treeContextMenu.value = {
    visible: true,
    x: event.clientX,
    y: event.clientY,
    entry,
  };
}

function hideTreeContextMenu() {
  treeContextMenu.value.visible = false;
}

// 点击文档任意位置关闭右键菜单
function onDocumentClick(event: MouseEvent) {
  const target = event.target as Node | null;
  if (
    treeContextMenu.value.visible &&
    target instanceof Element &&
    !target.closest(".code-editor-tree-context-menu")
  ) {
    hideTreeContextMenu();
  }
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  treeWidth.value = loadStoredTreeWidth();
  void loadDirectory("");
});

onUnmounted(() => {
  document.removeEventListener("click", onDocumentClick);
  stopTreeResize?.();
});

watch(
  () => props.rootPath,
  () => {
    directoryStack.value = [];
    selectedFile.value = null;
    fileContent.value = "";
    editorValue.value = "";
    dirty.value = false;
    consumedOpenFilePath.value = "";
    pendingOpenPath.value = "";
    void loadDirectory("");
  },
);

// 消费外部传入的"内置代码编辑器打开目标"（打开指定文件并定位到行）
let lastConsumedOpenTargetKey = "";
watch(
  () => props.openTarget,
  (target) => {
    if (!target?.filePath) return;
    // 若目标传的是绝对路径（其它调用方可能直接传 resolveSelectionFile 的绝对路径），
    // 这里以 props.rootPath 为基准转成相对路径，避免在根目录下找不到多级目录。
    // 注意：Windows 绝对路径是 `C:\...`，既不能用 startsWith('/') 判断，
    // 也不能用 replace(/^\/+/) 去头，统一交给 toRelativePath。
    const relative = isAbsolutePathLike(target.filePath)
      ? toRelativePath(props.rootPath ?? "", target.filePath)
      : stripLeadingSlash(target.filePath);
    if (!relative) return;
    // 引用稳定性防护：如果目标与上次已消费的完全相同，直接跳过，避免
    // "watch→打开文件→父组件重建 openTarget 对象→再次触发 watch" 的死循环。
    const key = `${relative}::${target.line ?? ""}`;
    if (key === lastConsumedOpenTargetKey) return;
    lastConsumedOpenTargetKey = key;
    pendingOpenPath.value = relative;
    pendingOpenLine.value = target.line ?? null;
    void (async () => {
      // 当前会话 rootPath 可能不同，以 target 为准
      await openFileByPath(relative, target.line ?? null);
    })();
  },
  { immediate: true },
);
</script>

<template>
  <section ref="panelEl" class="code-editor-panel" @keydown="handleKeydown">
    <aside
      class="code-editor-tree"
      :style="{ '--editor-tree-width': `${treeWidth}px` }"
    >
      <div class="code-editor-tree-head">
        <button
          v-if="currentRelativePath"
          type="button"
          class="code-editor-back"
          :title="t('common.back')"
          aria-label="返回上级目录"
          :disabled="directoryLoading"
          @click="goBackDirectory"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M9.85 3.15a.5.5 0 0 1 0 .7L6.71 7H12.5a.5.5 0 0 1 0 1H6.71l3.14 3.15a.5.5 0 0 1-.7.7l-4-4a.5.5 0 0 1 0-.7l4-4a.5.5 0 0 1 .7 0Z"
            />
          </svg>
        </button>
        <span
          class="code-editor-tree-title"
          :class="{ 'root-path': !currentRelativePath }"
          >{{ currentDirectoryLabel || t("agent.codeEditorRoot") }}</span
        >
        <button
          type="button"
          class="code-editor-refresh"
          title="刷新目录"
          aria-label="刷新目录"
          :disabled="directoryLoading"
          @click="refreshCurrentDirectory"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              fill="currentColor"
              d="M13.65 3.15a.5.5 0 0 1 .5.5v3.1a.5.5 0 0 1-.5.5h-3.1a.5.5 0 0 1-.35-.85l1.18-1.18a4.15 4.15 0 1 0 .4 5.04.5.5 0 1 1 .84.54 5.15 5.15 0 1 1-.52-6.3l1.2-1.2a.5.5 0 0 1 .35-.15Z"
            />
          </svg>
        </button>
      </div>
      <p v-if="directoryError" class="code-editor-error">
        {{ directoryError }}
      </p>
      <p
        v-else-if="directoryLoading && !entries.length"
        class="code-editor-loading"
      >
        加载中...
      </p>
      <p v-else-if="!entries.length" class="code-editor-empty">空目录</p>
      <div v-else ref="treeListRef" class="code-editor-tree-list">
        <button
          v-for="entry in entries"
          :key="entry.absolutePath"
          type="button"
          class="code-editor-tree-item"
          :class="{
            directory: entry.isDirectory,
            active:
              !entry.isDirectory &&
              consumedOpenFilePath ===
                (entry.absolutePath
                  ? pathFromAbsolute(entry.absolutePath)
                  : entry.name),
          }"
          @click="entry.isDirectory ? enterDirectory(entry) : openFile(entry)"
          @contextmenu.prevent.stop="showTreeContextMenu($event, entry)"
        >
          <span class="code-editor-tree-icon" aria-hidden="true">
            <svg v-if="entry.isDirectory" viewBox="0 0 16 16">
              <path
                fill="currentColor"
                d="M2.5 3.5A1.5 1.5 0 0 1 4 2h1.7c.4 0 .78.16 1.06.44l.85.85c.19.19.44.29.7.29H12a1.5 1.5 0 0 1 1.5 1.5v6.42A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5v-8Z"
              />
            </svg>
            <svg v-else viewBox="0 0 16 16">
              <path
                fill="currentColor"
                d="M3 1.5h6.3L13 5.2v9.3H3v-13Zm1 1v11h8V6H8.5V2.5H4Zm5.5.7V5h1.8L9.5 3.2ZM5.5 8A.5.5 0 0 1 6 7.5h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Zm0 2.5A.5.5 0 0 1 6 10h4a.5.5 0 0 1 0 1H6a.5.5 0 0 1-.5-.5Z"
              />
            </svg>
          </span>
          <span class="code-editor-tree-name">{{ entry.name }}</span>
          <span v-if="entry.isDirectory" class="code-editor-tree-badge"
            >Dir</span
          >
        </button>
      </div>
      <Teleport to="body">
        <Transition name="tree-context-fade">
          <div
            v-if="treeContextMenu.visible"
            class="code-editor-tree-context-menu"
            :style="{
              left: `${treeContextMenu.x}px`,
              top: `${treeContextMenu.y}px`,
            }"
            @mousedown.stop
            @click.stop
            @contextmenu.prevent.stop
          >
            <button
              type="button"
              @click="
                openFileInExternalEditor(treeContextMenu.entry!, 'vscode')
              "
            >
              <span class="code-editor-context-icon vscode" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="M23.15 2.587 18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.94a1.5 1.5 0 0 0-.85-1.353ZM11.05 12 3.543 5.72 9.273 12 3.543 18.28 11.05 12Zm11.95 7.05c0 .113-.07.22-.18.266l-3.34 1.607-8.56-7.807 8.56-7.807 3.34 1.608c.11.046.18.152.18.265Z"
                  />
                </svg>
              </span>
              <span>打开 VS Code</span>
            </button>
            <button
              type="button"
              @click="
                openFileInExternalEditor(treeContextMenu.entry!, 'cursor')
              "
            >
              <span class="code-editor-context-icon cursor" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"
                  />
                </svg>
              </span>
              <span>打开 Cursor</span>
            </button>
          </div>
        </Transition>
      </Teleport>
    </aside>
    <div
      class="code-editor-tree-resizer"
      role="separator"
      aria-orientation="vertical"
      :aria-valuemin="TREE_WIDTH_MIN"
      :aria-valuemax="TREE_WIDTH_MAX"
      :aria-valuenow="treeWidth"
      @mousedown="startTreeResize"
    >
      <span class="code-editor-tree-resizer-grip" aria-hidden="true">
        <i></i><i></i><i></i>
      </span>
    </div>
    <main class="code-editor-main">
      <template v-if="selectedFile">
        <header class="code-editor-main-head">
          <div class="code-editor-file-meta">
            <span class="code-editor-file-icon" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path
                  fill="currentColor"
                  d="M3 1.5h6.3L13 5.2v9.3H3v-13Zm1 1v11h8V6H8.5V2.5H4Zm5.5.7V5h1.8L9.5 3.2Z"
                />
              </svg>
            </span>
            <strong :title="selectedFile.path">{{ selectedFile.name }}</strong>
            <small>{{ selectedFile.path }}</small>
          </div>
          <div class="code-editor-main-actions">
            <span v-if="dirty" class="code-editor-dirty-badge">未保存</span>
            <span v-if="savedFlash" class="code-editor-saved-badge"
              >已保存</span
            >
            <button
              type="button"
              class="code-editor-save-btn"
              :disabled="!dirty || saving"
              @click="saveFile"
            >
              {{ saving ? "保存中..." : "保存" }}
            </button>
          </div>
        </header>
        <p v-if="fileError" class="code-editor-error">{{ fileError }}</p>
        <div v-else-if="fileLoading" class="code-editor-loading">加载中...</div>
        <div v-else class="code-editor-stage">
          <MonacoEditor
            ref="editorRef"
            :value="editorValue"
            width="100%"
            height="100%"
            :language="languageForPath(selectedFile.name)"
            theme="vs"
            :options="EDITOR_OPTIONS"
            @change="onChange"
            @editor-did-mount="onEditorDidMount"
          />
        </div>
      </template>
      <div v-else class="code-editor-main-empty">
        <svg viewBox="0 0 28 28" aria-hidden="true">
          <path
            d="M7 3.5h9l5 5v16H7v-21Z"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
          />
          <path
            d="M16 3.8v5h4.7M14 19V11.5M10.8 14.6 14 11.4l3.2 3.2"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <strong>选择左侧文件进行查看 / 编辑</strong>
        <span>支持代码高亮，修改后点击保存或 ⌘S 写回文件</span>
      </div>
    </main>
  </section>
</template>

<style scoped>
.code-editor-panel {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  gap: 0;
  overflow: hidden;
}

.code-editor-tree {
  flex: 0 0 var(--editor-tree-width, 224px);
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
  overflow: hidden;
  border: 0;
  border-right: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
}

.code-editor-tree-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 2.4rem;
  padding: 0.3rem 0.4rem;
  border-bottom: 1px solid rgba(158, 142, 122, 0.14);
}

.code-editor-tree-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.code-editor-tree-title.root-path {
  margin-left: 10px;
}

.code-editor-back,
.code-editor-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.code-editor-back svg,
.code-editor-refresh svg {
  width: 0.9rem;
  height: 0.9rem;
}

.code-editor-back:hover:not(:disabled),
.code-editor-refresh:hover:not(:disabled) {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  transform: none;
}

.code-editor-back:disabled,
.code-editor-refresh:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

.code-editor-tree-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0.3rem;
  display: flex;
  flex-direction: column;
  gap: 0.08rem;
}

.code-editor-tree-item {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-height: 1.9rem;
  padding: 0.2rem 0.5rem;
  border: 0;
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  text-align: left;
}

.code-editor-tree-item:hover {
  background: var(--primary-light);
  color: var(--text);
  transform: none;
}

.code-editor-tree-item.active,
.code-editor-tree-item.active:hover {
  background: rgba(74, 120, 91, 0.16);
  color: var(--text);
}

.code-editor-tree-item.active .code-editor-tree-icon {
  color: #47775a;
}

.code-editor-tree-item.directory .code-editor-tree-name {
  font-weight: 750;
}

.code-editor-tree-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
}

.code-editor-tree-item.directory .code-editor-tree-icon {
  color: #c7894b;
}

.code-editor-tree-icon svg {
  width: 0.9rem;
  height: 0.9rem;
}

.code-editor-tree-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 680;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-editor-tree-badge {
  flex: 0 0 auto;
  padding: 0.06rem 0.32rem;
  border-radius: 999px;
  background: rgba(158, 142, 122, 0.12);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 850;
}

/* 左侧文件树可拖拽分隔条（类 VSCode） */
.code-editor-tree-resizer {
  position: relative;
  flex: 0 0 auto;
  width: 12px;
  margin-right: 2px;
  margin-left: 2px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
}

.code-editor-tree-resizer::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 5px;
  width: 2px;
  border-radius: 999px;
  background: transparent;
  transition:
    background 0.16s ease,
    box-shadow 0.16s ease,
    transform 0.16s ease;
}

.code-editor-tree-resizer:hover::after,
.code-editor-tree-resizer:active::after {
  background: rgba(184, 149, 106, 0.66);
  box-shadow: 0 0 0 1px rgba(184, 149, 106, 0.14);
}

.code-editor-tree-resizer-grip {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 3px 4px;
  border: 1px solid rgba(158, 142, 122, 0.22);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 2px 6px rgba(91, 63, 37, 0.08);
  transition:
    background 0.16s ease,
    border-color 0.16s ease,
    box-shadow 0.16s ease,
    opacity 0.16s ease;
}

.code-editor-tree-resizer-grip i {
  display: inline-block;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: rgba(122, 111, 98, 0.72);
  transition: background 0.16s ease;
}

.code-editor-tree-resizer:hover .code-editor-tree-resizer-grip,
.code-editor-tree-resizer:active .code-editor-tree-resizer-grip {
  background: #fff;
  border-color: rgba(184, 149, 106, 0.4);
  box-shadow: 0 3px 8px rgba(91, 63, 37, 0.12);
  opacity: 0;
  pointer-events: none;
}

.code-editor-tree-resizer:hover .code-editor-tree-resizer-grip i,
.code-editor-tree-resizer:active .code-editor-tree-resizer-grip i {
  background: var(--primary-hover);
}

.code-editor-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
  overflow: hidden;
  padding: 5px 10px 10px 0;
}

.code-editor-main-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  min-height: 2.7rem;
  padding: 0.4rem 0.5rem;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: transparent;
}

.code-editor-file-meta {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.code-editor-file-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  height: 1.8rem;
  border-radius: 10px;
  background: rgba(74, 120, 91, 0.12);
  color: #47775a;
}

.code-editor-file-icon svg {
  width: 1rem;
  height: 1rem;
}

.code-editor-file-meta strong {
  overflow: hidden;
  color: var(--text);
  font-size: 13px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-editor-file-meta small {
  overflow: hidden;
  color: var(--text-faint);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-editor-main-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.code-editor-dirty-badge,
.code-editor-saved-badge {
  padding: 0.12rem 0.4rem;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 850;
  white-space: nowrap;
}

.code-editor-dirty-badge {
  background: rgba(215, 160, 60, 0.16);
  color: #a8791e;
}

.code-editor-saved-badge {
  background: rgba(52, 132, 82, 0.14);
  color: #348452;
}

.code-editor-save-btn {
  min-height: 1.9rem;
  padding: 0 0.75rem;
  border: 1px solid rgba(52, 132, 82, 0.32);
  border-radius: 999px;
  background: linear-gradient(145deg, #5bb77b 0%, #348452 100%);
  color: #fff;
  box-shadow: 0 6px 14px rgba(52, 132, 82, 0.2);
  font-size: 12px;
  font-weight: 850;
}

.code-editor-save-btn:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-1px);
}

.code-editor-save-btn:disabled {
  cursor: not-allowed;
  opacity: 0.48;
  box-shadow: none;
}

.code-editor-error {
  flex: 0 0 auto;
  margin: 0;
  padding: 0.45rem 0.6rem;
  border: 1px solid rgba(199, 91, 91, 0.2);
  border-radius: 0.6rem;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.4;
}

.code-editor-loading {
  flex: 1;
  margin: auto;
  color: var(--text-faint);
  font-size: 13px;
}

.code-editor-empty {
  flex: 1;
  margin: auto;
  color: var(--text-faint);
  font-size: 13px;
}

.code-editor-stage {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: #fff;
}

.code-editor-main-empty {
  flex: 1;
  min-width: 0;
  min-height: 10rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 1.5rem;
  border: 1px dashed var(--border-strong);
  border-radius: 0.8rem;
  background: rgba(255, 255, 255, 0.52);
  color: var(--text-secondary);
  text-align: center;
}

.code-editor-main-empty svg {
  width: 2.4rem;
  height: 2.4rem;
  color: #47775a;
}

.code-editor-main-empty strong {
  color: var(--text);
  font-size: 14.5px;
}

.code-editor-main-empty span {
  color: var(--text-faint);
  font-size: 12px;
}

.code-editor-stage :deep(.monaco-component) {
  display: none;
}

/* 文件右键菜单 */
.code-editor-tree-context-menu {
  position: fixed;
  z-index: 2620;
  min-width: 10.5rem;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 14px 36px rgba(91, 63, 37, 0.16);
  backdrop-filter: blur(14px);
  -webkit-app-region: no-drag;
}

.code-editor-tree-context-menu button {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  min-height: 2.15rem;
  padding: 0.42rem 0.58rem;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
  font-size: 13px;
  font-weight: 800;
  text-align: left;
  white-space: nowrap;
}

.code-editor-tree-context-menu button:hover {
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  transform: none;
}

.code-editor-context-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 0.35rem;
}

.code-editor-context-icon svg {
  width: 0.95rem;
  height: 0.95rem;
}

.code-editor-context-icon.vscode {
  background: rgba(0, 122, 204, 0.12);
  color: #007acc;
}

.code-editor-context-icon.cursor {
  background: rgba(20, 21, 24, 0.08);
  color: #141518;
}

.tree-context-fade-enter-active,
.tree-context-fade-leave-active {
  transition:
    opacity 0.12s ease,
    transform 0.12s ease;
}

.tree-context-fade-enter-from,
.tree-context-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px) scale(0.98);
}
</style>

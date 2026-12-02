<script setup lang="ts">
import { ref, watch } from 'vue'
import MonacoEditor from 'monaco-editor-vue3'
import { editor as monacoEditorApi } from 'monaco-editor'

type MonacoTextModel = Parameters<typeof monacoEditorApi.setModelLanguage>[0]

/**
 * Monaco 底层 editor 实例的最小接口。
 * 只有 editorDidMount 拿得到真身（monaco-editor-vue3 没有 expose editor），
 * 切语言必须走这个实例（与 DataRecordsPanel / ProjectCodeEditor 一致）。
 */
type MonacoRawEditor = {
  getValue?: () => string
  setValue?: (value: string) => void
  layout?: () => void
  updateOptions?: (options: Record<string, unknown>) => void
  onDidChangeModelContent?: (listener: () => void) => { dispose: () => void }
  onDidBlurEditorWidget?: (listener: () => void) => { dispose: () => void }
  getModel?: () => MonacoTextModel | null
}

const props = withDefaults(defineProps<{
  value: string
  language?: string
  placeholder?: string
  readonly?: boolean
  invalid?: boolean
  height?: number
}>(), {
  language: 'json',
  placeholder: '',
  readonly: false,
  invalid: false,
  height: 150,
})

const emit = defineEmits<{
  'update:value': [value: string]
  blur: []
}>()

const editorValue = ref(props.value)

/**
 * 底层 editor 实例**不能**放进响应式 ref。
 *
 * `ref(rawEditor)` 会把整个编辑器对象图（model / tokenizer / bracketPairsTree…）
 * 深度代理成 Proxy，而 `applyModelLanguage` 会在 watch 副作用里读它的内部属性，
 * 读到的每个属性都变成 watch 依赖 —— `setModelLanguage` 又触发模型内部读取，
 * 于是副作用互相触发，主线程锁死（DataRecordsPanel 踩过同样的坑）。
 * 它只是命令式句柄，不参与渲染，所以用普通 `let`。
 */
let rawEditor: MonacoRawEditor | null = null

/**
 * 切换工具节点类型后，Monaco 的 model 语言不会跟着 `:language` 变
 * （monaco-editor-vue3 只监听 value 与 options）。
 *
 * 不切换的后果：节点从 `run_command` 改成 `run_javascript` 后，model 仍是 json，
 * JSON 校验器把 `console.log(...)` 判成语法错误，输入框里挂上红色波浪线。
 * 因此这里在拿到底层实例后手动 setModelLanguage。
 */
function applyModelLanguage(language: string) {
  const model = rawEditor?.getModel?.()
  if (!model) return
  if (model.getLanguageId() === language) return
  monacoEditorApi.setModelLanguage(model, language)
}

watch(
  () => props.language,
  (language) => applyModelLanguage(language),
)

const editorOptions = {
  minimap: { enabled: false },
  fontSize: 12,
  lineNumbers: 'off',
  scrollBeyondLastLine: false,
  wordWrap: 'on',
  automaticLayout: true,
  tabSize: 2,
  fontFamily: 'var(--font-mono)',
  readOnly: false,
  glyphMargin: false,
  folding: false,
  lineDecorationsWidth: 8,
  lineNumbersMinChars: 0,
  renderLineHighlight: 'line',
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  scrollbar: {
    verticalScrollbarSize: 7,
    horizontalScrollbarSize: 7,
    alwaysConsumeMouseWheel: false,
  },
  padding: { top: 10, bottom: 10 },
  contextmenu: true,
  smoothScrolling: true,
  cursorSmoothCaretAnimation: 'on',
  quickSuggestions: false,
  suggestOnTriggerCharacters: false,
  parameterHints: { enabled: false },
}

watch(
  () => props.value,
  (value) => {
    // 只同步本地镜像；真正写进编辑器由 monaco-editor-vue3 内部的 value watcher 完成，
    // 这里再调一次 setValue 会重复重置光标。
    editorValue.value = value
  },
)

watch(
  () => props.readonly,
  (readonly) => {
    rawEditor?.updateOptions?.({ readOnly: readonly })
  },
)

function onEditorDidMount(editor: MonacoRawEditor) {
  rawEditor = editor
  if (editor.getValue?.() !== props.value) editor.setValue?.(props.value)
  editor.updateOptions?.({ readOnly: props.readonly })
  editor.onDidChangeModelContent?.(() => {
    const value = editor.getValue?.() ?? ''
    editorValue.value = value
    emit('update:value', value)
  })
  editor.onDidBlurEditorWidget?.(() => emit('blur'))
  // 组件挂载时上游给的 language 可能还没生效（model 由 MonacoEditor 内部创建），
  // 这里补一次，避免首帧仍按默认语言校验。
  applyModelLanguage(props.language)
  requestAnimationFrame(() => editor.layout?.())
}
</script>

<template>
  <div
    class="workflow-parameter-editor"
    :class="{ invalid, readonly }"
    :style="{ height: `${height}px` }"
  >
    <MonacoEditor
      :value="editorValue"
      width="100%"
      height="100%"
      :language="language"
      theme="vs"
      :options="editorOptions"
      @change="editorValue = $event; emit('update:value', $event)"
      @editor-did-mount="onEditorDidMount"
    />
    <span v-if="placeholder && !value" class="workflow-parameter-placeholder">
      {{ placeholder }}
    </span>
  </div>
</template>

<style scoped>
.workflow-parameter-editor {
  position: relative;
  width: 100%;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
  box-shadow: inset 0 1px 2px rgba(82, 68, 52, 0.04);
  transition: border-color 0.15s var(--ease-out), box-shadow 0.15s var(--ease-out), background 0.15s var(--ease-out);
}

.workflow-parameter-editor:focus-within {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: 0 0 0 2px var(--primary-light), inset 0 1px 2px rgba(82, 68, 52, 0.04);
}

.workflow-parameter-editor.invalid {
  border-color: var(--danger);
  box-shadow: 0 0 0 1px rgba(199, 91, 91, 0.28);
}

.workflow-parameter-editor.readonly {
  opacity: 0.72;
}

.workflow-parameter-placeholder {
  position: absolute;
  top: 0.72rem;
  left: 0.72rem;
  right: 0.72rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1.45;
  pointer-events: none;
}

:deep(.monaco-editor),
:deep(.monaco-editor-background),
:deep(.monaco-editor .margin) {
  background: var(--bg-deep) !important;
}

:deep(.monaco-editor .view-line),
:deep(.monaco-editor textarea) {
  font-family: var(--font-mono) !important;
}

:deep(.monaco-editor .focused .selected-text),
:deep(.monaco-editor .selected-text) {
  background-color: rgba(184, 149, 106, 0.22) !important;
}

:deep(.monaco-editor .current-line) {
  border: none !important;
}

:deep(.monaco-editor .line-numbers.active-line-number),
:deep(.monaco-editor .current-line-margin) {
  background: transparent !important;
}
</style>

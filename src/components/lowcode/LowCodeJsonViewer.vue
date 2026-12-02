<script setup lang="ts">
/**
 * 只读 JSON 查看器（Monaco，`json` 语言）。
 *
 * 为什么不再用 `<pre>{格式化后的文本}</pre>`：
 * 接口响应动辄几层嵌套、几十个字段，`<pre>` 只能整段滚着看 —— 用户要找
 * 「分页包在 data.list 还是 rows」时得靠肉眼对齐缩进，滚动两屏就丢了上下文。
 * 换成 Monaco 之后才有两件真正影响效率的能力：
 *  1. **行号 + 可折叠**：对象 / 数组左侧的折叠箭头，能把无关字段收起来，
 *     只看自己关心的那一支（默认全部展开，需要时再收 —— 反过来做会让用户
 *     以为「响应里只有这几行」）；
 *  2. **语法高亮 + 括号匹配**：一层 `{` 配哪一层 `}` 一眼看得出来，
 *     这正是手写「取值路径」时最容易数错的地方。
 *
 * 非 JSON 响应（HTML 错误页 / 纯文本）走 `plaintext`：解析失败就原样展示 ——
 * 「至少能看到原文」比「什么都看不到」有用：拿到一段 HTML 就能立刻判断
 * 「这个地址被重定向到登录页了」。这时没有折叠，也没有红色波浪线
 * （用 `json` 语言渲染 HTML 会整段标红，反而像我们的解析出错了）。
 */
import { computed, watch } from 'vue'
import MonacoEditor from 'monaco-editor-vue3'
import { editor as monacoEditorApi } from 'monaco-editor'

type MonacoTextModel = Parameters<typeof monacoEditorApi.setModelLanguage>[0]

/** 底层实例的最小接口：只需要切语言，不需要完整 Monaco 类型 */
type MonacoRawEditor = {
  getModel?: () => MonacoTextModel | null
  layout?: () => void
  updateOptions?: (options: Record<string, unknown>) => void
}

const props = withDefaults(
  defineProps<{
    /** 服务端返回的原始文本（未格式化） */
    content: string
    height?: number
  }>(),
  { height: 260 },
)

/**
 * 格式化 + 判定语言，一次算完。
 *
 * 两件事必须绑在一起：能 `JSON.parse` 才说明是 JSON，才值得用 `json` 语言
 * 去高亮和折叠；解析失败就退回纯文本。分成两个 computed 会各 parse 一遍，
 * 200KB 的响应在每次重渲染时会明显掉帧。
 */
const view = computed<{ text: string; language: string }>(() => {
  const raw = props.content ?? ''
  if (!raw) return { text: '', language: 'plaintext' }
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), language: 'json' }
  } catch {
    return { text: raw, language: 'plaintext' }
  }
})

/**
 * 编辑器实例**不能**进响应式 ref —— 与仓库里其它 Monaco 用法同因：
 * `ref()` 会把整个编辑器对象图深度代理，watch 副作用读它内部属性会互相触发。
 */
let rawEditor: MonacoRawEditor | null = null

/**
 * options 必须是稳定引用：模板里写对象字面量的话每次渲染都是新引用，
 * `monaco-editor-vue3` 会对它做 deep watch 并反复 `updateOptions`。
 */
const editorOptions = {
  readOnly: true,
  domReadOnly: true,
  minimap: { enabled: false },
  fontSize: 11,
  lineHeight: 16,
  lineNumbers: 'on',
  lineNumbersMinChars: 3,
  // 折叠是本组件的核心能力之一：箭头常驻，不用把鼠标挪过去才出现
  folding: true,
  showFoldingControls: 'always',
  foldingHighlight: false,
  unfoldOnClickAfterEndOfLine: true,
  wordWrap: 'on',
  automaticLayout: true,
  scrollBeyondLastLine: false,
  renderLineHighlight: 'none',
  glyphMargin: false,
  lineDecorationsWidth: 6,
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  scrollbar: {
    verticalScrollbarSize: 7,
    horizontalScrollbarSize: 7,
    // 滚到底之后把手势还给外层面板，否则小窗口里会被「困住」
    alwaysConsumeMouseWheel: false,
  },
  padding: { top: 6, bottom: 6 },
  // 只读视图里不需要补全 / 提示浮层，它们会盖住正要看的数据
  quickSuggestions: false,
  suggestOnTriggerCharacters: false,
  parameterHints: { enabled: false },
  contextmenu: false,
  stickyScroll: { enabled: false },
}

/**
 * 语言要手动切。
 *
 * `monaco-editor-vue3` 只在创建时把 `language` 塞进 options，之后 prop 变化
 * 不会同步（它只 watch value 与 options）—— 而这里的语言是「响应的内容」
 * 决定的，用户重新试跑一次就可能从 JSON 变成 HTML。不切的话要么 JSON
 * 没有折叠，要么 HTML 被当成 JSON 整段标红。
 */
function applyLanguage(language: string) {
  const model = rawEditor?.getModel?.()
  if (model && model.getLanguageId() !== language) {
    monacoEditorApi.setModelLanguage(model, language)
  }
}

function onEditorDidMount(editor: MonacoRawEditor) {
  rawEditor = editor
  applyLanguage(view.value.language)
}

watch(
  () => view.value.language,
  (language) => applyLanguage(language),
)
</script>

<template>
  <div class="lc-json-viewer" :style="{ height: `${height}px` }">
    <MonacoEditor
      :value="view.text"
      :language="view.language"
      theme="vs"
      :options="editorOptions"
      @editor-did-mount="onEditorDidMount"
    />
  </div>
</template>

<style scoped>
.lc-json-viewer {
  position: relative;
  width: 100%;
  overflow: hidden;
  border-radius: 6px;
  background: var(--bg-base, #fff);
}

.lc-json-viewer:focus-within {
  box-shadow: inset 0 0 0 1px var(--primary);
}
</style>

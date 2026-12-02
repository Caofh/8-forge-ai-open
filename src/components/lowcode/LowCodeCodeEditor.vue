<script setup lang="ts">
/**
 * 低代码代码编辑器（Monaco）。默认 `language=javascript`（事件代码 / 初始化代码），
 * `language="json"` 保留给真正**必须是 JSON**、写错了要当场划红线的地方，
 * `language="json-loose"` 用于基座数据、接口 / 模块的请求体：同样的 JSON 高亮与折叠，
 * 但**不做语法校验**（见 LOOSE_JSON_LANGUAGE），只在内容不是合法 JSON 时给一句轻提示，
 * `language="http-headers"` 用于「一行一个 key: value」的请求头（自定义高亮，不校验）。
 *
 * 单独包一层而不是直接用 `monaco-editor-vue3`，原因有三个：
 *  1. 事件面板里会有 N 个编辑器（一条事件一个），每个都写一遍 options 太啰嗦；
 *  2. Monaco 必须切到对应语言，否则 `ctx.toast()` 会被当成 JSON 语法错误标红、
 *     JSON 片段又没有折叠与括号校验 —— 而 `monaco-editor-vue3` 只监听 value 与
 *     options，不监听 language，必须拿到底层实例手动 `setModelLanguage`
 *     （与 WorkflowParameterEditor 同因）；
 *  3. 代码是「边写边生效」的，外部没有撤销栈，所以失焦时才 commit，
 *     避免每敲一个字符就触发一次父级的全页面重算。
 *
 * 另外提供「放大编辑」：JS 代码动辄四五十行，140px 高的框里只能看到五六行，
 * 写循环 + 判断时几乎全程在滚动。
 *
 * 放大之后右半屏（90vw 里多出来的那部分）不是空白，而是两列：
 *
 *  - 「快捷编码 / 快捷键」两个页签（LowCodeSnippetPane）：
 *    一份照抄即用的示例清单（code-snippets.ts）。点一条就插到光标处 ——
 *    用户真正的卡点是「ctx.fetch 的第二个参数怎么写」，而不是「有没有这个函数」。
 *    清单按 `snippetScope` 过滤，初始化代码旁边不会出现只有事件里才有的 ctx.el / ctx.row。
 *  - 「AI 助手」（LowCodeCodeAssistPane）：提一句要求，让它改这一段代码。
 *    与示例清单分开成两列而不是并成一个页签：查表与提需求是两种心智，
 *    而且经常要「先搜一条示例、再让它在示例基础上改」。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import MonacoEditor from 'monaco-editor-vue3'
import {
  KeyCode as MonacoKeyCode,
  KeyMod as MonacoKeyMod,
  Range as MonacoRange,
  editor as monacoEditorApi,
  languages as monacoLanguages,
} from 'monaco-editor'
import { parseLooseJson } from '@shared/lowcode/loose-json'
import LowCodeSnippetPane from './LowCodeSnippetPane.vue'
import LowCodeCodeAssistPane from './LowCodeCodeAssistPane.vue'
import type { SnippetScope } from './code-snippets'
import type { LowCodeAssistSurface } from '@shared/lowcode/types'

const { t } = useI18n({ useScope: 'global' })

type MonacoTextModel = Parameters<typeof monacoEditorApi.setModelLanguage>[0]

/**
 * 「一行一个 key: value」的请求头语言。
 *
 * Monaco 自带的 ini 也认 `key = value`，但它是 `=` 与 `[section]` 的语法，
 * 拿来做 HTTP 请求头会把 `Authorization: Bearer x` 整行当普通文本、`[` 还会被当成分节。
 * 这里注册一个极小的语言：冒号前是 key，冒号是分隔符，后面是值；**不做任何校验** ——
 * 请求头的值本来就可以写 `{{token}}` 这种插值占位，标红只会制造噪音。
 *
 * token 名必须挑 vs 主题里**有配色**的那几个：`attribute.name` 在 vs 里是纯红
 * （#FF0000），一眼看过去像语法错误；`key`（#863B00）才是「名字」该有的颜色。
 * `{{...}}` 用 `attribute.value`（#0451A5）单独提出来，方便一眼扫到插值占位。
 */
const HEADERS_LANGUAGE = 'http-headers'

if (!monacoLanguages.getLanguages().some((item) => item.id === HEADERS_LANGUAGE)) {
  monacoLanguages.register({
    id: HEADERS_LANGUAGE,
    // 只要「冒号分隔的 key」这一层，不要 .json/.js 那套扩展名映射
    extensions: [],
  })
  monacoLanguages.setMonarchTokensProvider(HEADERS_LANGUAGE, {
    defaultToken: '',
    tokenizer: {
      root: [
        // 整行注释（以 # 或 // 开头）：方便临时停用一行
        [/^\s*[#/]{1,2}.*$/, 'comment'],
        // key: value —— 冒号前是名字，冒号是分隔符，余下是值
        [/^([#\w.-]+)(\s*)(:)/, ['key', '', 'delimiter']],
        /*
         * 值的部分先单独切出 `{{变量}}`：必须排在 `[^{]+` 前面，
         * 否则整段值会被一条规则一口吃掉，插值占位就没有颜色了。
         */
        [/\{\{[^}]*\}\}/, 'attribute.value'],
        [/[^{]+/, 'string'],
        [/\{/, 'string'],
      ],
    },
  })
}

/**
 * 「看着像 JSON、但不当 JSON 校验」的语言，用于基座数据与接口 / 模块的请求体。
 *
 * 为什么不能直接用 `json`：那套语言背后挂着 JSON worker，写错一个逗号、
 * 少一个引号、或者值里写 `{{变量}}` 占位，编辑器立刻在下面划一排红波浪线。
 * 这些框里的内容本来就可能：
 *  - 只是**半成品**（边写边存、复制接口示例只粘了一半）；
 *  - 用 `{{@rowId}}` 这类插值占位（本身不是合法 JSON 字面量）；
 *  - 根本不是 JSON（有些接口收 form 编码 / 纯文本）。
 * 红色波浪线在这三种情况下都是**误报**，用户会以为自己把面板写坏了。
 *
 * 做法：注册一个独立的语言 id —— 只抄 JSON 的分词器（key / 值 / 数字 / 括号
 * 与 vs 主题下 `json` 完全同一套配色），**不注册任何诊断 provider**，
 * 于是永远不会有红波浪线；不合法只在编辑器下方给一句灰字轻提示（见 looseJsonHint）。
 *
 * 为什么不直接把 `jsonDefaults.setDiagnosticsOptions({ validate: false })` 关掉：
 * 那是全局开关，会把这个组件之外的地方（文件预览、工作流参数里的 JSON）也一并
 * 失去校验 —— 那些地方确实需要「写错了当场标红」。这里只换掉自己用的语言 id，
 * 影响范围就是调用点显式写了 `json-loose` 的那几个框。
 */
const LOOSE_JSON_LANGUAGE = 'json-loose'

if (!monacoLanguages.getLanguages().some((item) => item.id === LOOSE_JSON_LANGUAGE)) {
  monacoLanguages.register({
    id: LOOSE_JSON_LANGUAGE,
    // 不接管 .json 扩展名：文件树里真正的 JSON 仍走带校验的那套
    extensions: [],
  })
  monacoLanguages.setMonarchTokensProvider(LOOSE_JSON_LANGUAGE, {
    defaultToken: '',
    /*
     * 括号配色写对象形式而不是 `['{', '}', 'token']` 三元素数组：
     * `brackets` 的类型是 `[open, close]` 或 `{ open, close, token }`，
     * 三元素那种写法过不了类型检查。
     */
    brackets: [
      { open: '{', close: '}', token: 'delimiter.bracket.json' },
      { open: '[', close: ']', token: 'delimiter.array.json' },
    ],
    tokenizer: {
      root: [
        [/\s+/, ''],
        /*
         * key 用「后面跟着冒号」来判定，需要 lookahead —— Monarch 的规则本身就是
         * 普通 RegExp，允许 `(?=...)`（basic-languages 里的 perl / csharp 都这么写）。
         * 必须排在普通字符串规则前面，否则整段 `"a":` 会被当成值。
         */
        [/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'string.key.json'],
        [/"(?:[^"\\]|\\.)*"/, 'string.value.json'],
        [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number.json'],
        [/\b(?:true|false|null)\b/, 'keyword.json'],
        [/[{}]/, 'delimiter.bracket.json'],
        [/[[\]]/, 'delimiter.array.json'],
        [/[,:]/, 'delimiter'],
        /*
         * 兜底：`{{占位}}`、`// 注释`、单引号字符串、裸词…… 一律按默认色渲染。
         * 这一条是「不标红」的关键 —— 没有它，未识别字符会落到 defaultToken 之外，
         * Monarch 也不会报错，但少了它 `{{` 会被拆成两个括号 token，看起来像结构。
         */
        [/[^\s{}[\]:,"]+/, ''],
        [/./, ''],
      ],
    },
  })
  monacoLanguages.setLanguageConfiguration(LOOSE_JSON_LANGUAGE, {
    brackets: [
      ['{', '}'],
      ['[', ']'],
    ],
    autoClosingPairs: [
      { open: '{', close: '}', notIn: ['string'] },
      { open: '[', close: ']', notIn: ['string'] },
      { open: '"', close: '"', notIn: ['string'] },
    ],
    surroundingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '"', close: '"' },
    ],
    /*
     * 允许 Ctrl+/ 注释掉一行：调接口时最常见的用法就是临时停掉一个字段。
     * JSON 严格说没有注释，但这个语言本来就不校验（提示语已说明「不是合法 JSON」）。
     */
    comments: {
      lineComment: '//',
      blockComment: ['/*', '*/'],
    },
    /*
     * 折叠靠缩进（这个语言没有 worker 提供折叠区间，Monaco 会退回缩进折叠）。
     * JSON 的层级本来就是缩进体现的，与 `json` 语言下折叠出来的结果一致。
     */
  })
}

type MonacoPosition = { lineNumber: number; column: number }

/**
 * 一处选区的**行**范围。
 *
 * 快捷键全部以「整行」为单位，所以这里只关心行号，`startColumn` / `endColumn`
 * 只在判断「选区是不是正好收在下一行行首」时用一次。
 */
type MonacoSelectionLike = {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

type MonacoRawEditor = {
  layout?: () => void
  updateOptions?: (options: Record<string, unknown>) => void
  getModel?: () => MonacoTextModel | null
  onDidBlurEditorWidget?: (listener: () => void) => { dispose: () => void }
  /** 把焦点交给编辑区。放大之后必须用，见 toggleExpand 的注释 */
  focus?: () => void
  /** 「快捷编码」插入要用：当前光标 / 选区位置 */
  getPosition?: () => MonacoPosition | null
  setPosition?: (position: MonacoPosition) => void
  /** 插入一段文本（保留在 Monaco 的撤销栈里，Ctrl/Cmd+Z 能撤掉） */
  executeEdits?: (source: string, edits: Array<Record<string, unknown>>) => boolean
  /** 插入前打一个撤销快照，否则一次插入会和前面敲的字合并成一步 */
  pushUndoStop?: () => boolean
  /** 所有选区（Cmd+D 整行删除 / ⌥Cmd+↓ 整行复制都要逐段处理） */
  getSelections?: () => MonacoSelectionLike[] | null
  setSelections?: (selections: MonacoRange[]) => void
  /**
   * 注册带键位的编辑器命令。
   *
   * 用它而不是在 window 上挂 keydown：Monaco 自己那套 keybinding 会处理
   * 「焦点在哪、编辑器是不是只读、按键有没有被输入法吃掉」，并且保证
   * `preventDefault` 发生在正确的位置 —— 手写 keydown 在这些细节上一定会漏。
   */
  addAction?: (descriptor: {
    id: string
    label: string
    precondition?: string
    keybindings?: number[]
    keybindingContext?: string
    run: (editor: MonacoRawEditor) => void | Promise<void>
  }) => { dispose: () => void }
}

const props = withDefaults(
  defineProps<{
    value: string
    height?: number
    readonly?: boolean
    /** Monaco 语言：事件 / 初始化代码用 javascript，基座数据与请求体用 json-loose，请求头用 http-headers */
    language?: 'javascript' | 'json' | 'json-loose' | 'http-headers'
    /**
     * `json-loose` 的轻提示文案，不传用默认那句（「仍会按原文发送…」）。
     *
     * 基座数据与请求体的「不合法」后果不一样：前者是「点应用才报错」，后者是
     * 「原样发出去」，默认那句里提到「form 编码 / 纯文本」放在基座数据下面会莫名其妙，
     * 所以由调用点按场景传一句。
     */
    looseHint?: string
    /**
     * 只在内容「看着是结构」（以 `{` 或 `[` 开头）时才出轻提示。
     *
     * 常量值这类**不限类型**的输入框要打开它：写一段普通文字（`hello`）本来就该
     * 原样注入，每次都提示「不是合法 JSON」纯属噪音；但真写了 `{ "a": ` 这种
     * 半截对象时提示很有价值 —— 它提醒你这段会变成字符串而不是对象。
     */
    looseHintWhenStructured?: boolean
    /**
     * 空内容时的占位提示。Monaco 原生 `placeholder` 选项只对「完全为空」生效，
     * 与原先 textarea 的 placeholder 行为一致，所以直接透传。
     */
    placeholder?: string
    /**
     * 是否边输边提交（默认 false：失焦才提交）。
     *
     * 事件 / 初始化代码要点「执行」才生效，逐字提交只会让父级反复重算，没有收益；
     * 而基座数据那边的「可用基座字段」「JSON 是否合法」提示是随输入实时变化的，
     * 这类场景就要打开它。
     */
    liveUpdate?: boolean
    /**
     * 是否显示「放大编辑」按钮。
     *
     * 不传时按语言推断：JS 代码（页面初始化 / 模块初始化 / 事件）默认开，
     * JSON 与请求头默认关 —— 那两类本来就短，放大只会把面板顶满。
     * 传 `false` 可以强行关掉（例如一处只读的代码预览）。
     */
    expandable?: boolean
    /** 放大后在浮层标题栏显示「你在编辑什么」，不传就只显示语言名 */
    label?: string
    /**
     * 放大态右侧「快捷编码」的清单范围：页面初始化 / 模块初始化 / 事件。
     *
     * 必须由调用点传：同一段 JS 在不同位置能用的 ctx 不一样
     * （初始化代码里没有 ctx.fetch / ctx.el / ctx.row），猜错的代价是用户点了示例
     * 插进去、运行时报「不是函数」，还看不出为什么。
     * 不传按 'block' 处理 —— 它是最小公倍数，最多漏几条，不会给出错的。
     */
    snippetScope?: SnippetScope
    /**
     * 放大态右栏「AI 助手」把这段代码当成什么（决定提示词里给哪些 ctx 能力）。
     *
     * 不传时按语言 + snippetScope 推断（见 assistSurface）：JS 编辑器一定有对应
     * 的作用域，JSON 编辑器按「协议源码 / 其他 JSON」两档 —— 推断不出来的
     * 才落到 `code`（只给最通用的一套能力）。
     */
    assistSurface?: LowCodeAssistSurface
    /** 是否在放大态挂 AI 助手栏。默认开（只读编辑器也不挂 —— 应用了也存不下） */
    assistable?: boolean
    /**
     * 「AI 助手」对话记录的存储 key（见 `@/utils/lowcode-assist-store`）。
     *
     * 由调用点给出**页面 / 模块**维度的稳定 id：对话要跟着「这个模块」走，
     * 下次打开同一个模块自动回填历史；传空则不持久化（只在本轮打开期间存在）。
     */
    assistKey?: string
  }>(),
  {
    height: 132,
    readonly: false,
    language: 'javascript',
    looseHint: '',
    looseHintWhenStructured: false,
    placeholder: '',
    liveUpdate: false,
    expandable: undefined,
    label: '',
    snippetScope: 'block',
    assistSurface: undefined,
    assistable: true,
    assistKey: '',
  },
)

const emit = defineEmits<{
  'update:value': [value: string]
}>()

/**
 * 组件在放大态会渲染出「遮罩 + 占位 + 编辑器」三个根节点（片段）。
 * 片段组件无法自动继承外部传进来的 class / 属性（Vue 会直接警告并丢弃），
 * 而调用点确实会传 `class="is-source-headers"` 这类标记 —— 所以关掉自动继承，
 * 手动把它们绑到真正的编辑器根节点上。
 */
defineOptions({ inheritAttrs: false })

/** 本地镜像：typing 时只更新它，失焦 / 外部 value 变化时才向外提交 */
const localValue = ref(props.value)

/**
 * 底层实例不能进响应式 ref —— `ref()` 会把整个编辑器对象图深度代理成 Proxy，
 * watch 副作用读它内部属性会互相触发、主线程锁死（仓库里已踩过这个坑）。
 */
let rawEditor: MonacoRawEditor | null = null

/**
 * 整行删除 / 整行复制这两个 addAction 的句柄。
 *
 * 必须留住并在卸载时 dispose：`addAction` 内部注册的是**全局**命令
 * （命令表在 Monaco 里是单例），不 dispose 的话每开关一次面板就多一组命令，
 * 而且旧命令闭包里抓的是已经卸载的编辑器实例。
 */
let lineShortcutDisposables: Array<{ dispose: () => void }> = []

/** 是否处于「放大到整屏 90%」状态 */
const expanded = ref(false)
/**
 * AI 助手栏的实例。
 *
 * 只为一件事：Esc 的归属。用户可能正停在「查看代码」详情视图里，那一下 Esc
 * 应该只退回对话；这个判断只有子组件自己知道（见 LowCodeCodeAssistPane 的 handleEscape）。
 */
const assistPaneRef = ref<InstanceType<typeof LowCodeCodeAssistPane> | null>(null)

/**
 * 按钮显不显示。
 *
 * 用语言推断而不是让 7 个调用点各自声明：漏一个就会出现「这条事件的代码
 * 能放大、那条不能」的不一致，而用户完全无法理解差异从哪来。
 */
const canExpand = computed(() => props.expandable ?? props.language === 'javascript')

/**
 * 放大态要不要挂「快捷编码」。
 *
 * 只给 JS 挂：清单里全是 `ctx.xxx`，JSON 与请求头里写这些没有意义，
 * 列出来反而让人以为「这里也能调接口」。
 */
const showSnippets = computed(() => props.language === 'javascript')

/**
 * AI 助手该把这段代码当成什么。
 *
 * 推断而不是让 7 个调用点各自声明理由与 snippetScope 相同：漏一个就会出现
 * 「这段代码能问 AI、那段不能」或者更糟的「事件代码被当成初始化代码改」——
 * 后者产出的代码看着正常，而 ctx.row 永远是 undefined，用户查不出来。
 *
 * JSON 编辑器有两种命运：一种是「自定义模块的协议源码」（要按协议约定改），
 * 一种是请求体 / 基座数据（不是代码，AI 无从下手，也不该插手）——所以
 * 只有调用点显式声明 `assistSurface="protocol"` 时 JSON 才挂 AI 助手。
 */
const assistSurface = computed<LowCodeAssistSurface>(() => {
  if (props.assistSurface) return props.assistSurface
  if (props.language === 'javascript') {
    if (props.snippetScope === 'page') return 'page-init'
    if (props.snippetScope === 'event') return 'event'
    return 'block-init'
  }
  return 'protocol'
})

/**
 * 挂不挂 AI 助手栏。
 *
 * 只读（停用的事件）不挂：模型给了改后代码，用户点「应用」也存不下来 —— 那排按钮
 * 等于死的。请求体 / 基座数据这类不是代码的 JSON 也不挂，得调用点显式说
 * `assistSurface="protocol"` 才算「这是要改的协议源码」。
 */
const showAssist = computed(() => {
  if (!props.assistable || props.readonly) return false
  if (props.language === 'javascript') return true
  return props.assistSurface === 'protocol'
})

const surfaceLabel = computed(() => {
  if (props.label) return props.label
  if (props.language === 'json' || props.language === 'json-loose') return 'JSON'
  if (props.language === 'http-headers') return t('lowcode.codeExpandHeadersLabel')
  return 'JavaScript'
})

/**
 * `json-loose` 的轻提示：内容真的解析不了时在编辑器下方说一句。
 *
 * 为什么不直接标红（把 language 写回 `json`）：这些框里的内容本来就可能带
 * `{{@rowId}}` 这种插值占位、可能只是半成品、也可能压根不是 JSON（form 编码 /
 * 纯文本），三种情况都是**正常输入**，红色波浪线只会让人以为自己把面板写坏了。
 *
 * 判断用的是 `parseLooseJson`（与基座数据落盘时同一套），不是 `JSON.parse`：
 * 基座数据写 `{ a: 888 }` 在运行时就是对的，不该因为「不是严格 JSON」而提示。
 * 只有真·解析不了（括号没闭合、`{"a": }`）才会出这句灰字。
 *
 * 用 `localValue` 而不是 `value`：失焦才提交的用法下（模块属性里的请求体），
 * 提示要跟着正在敲的字变化，而不只是跟着已落盘的值。
 *
 * 文案由调用点用 `looseHint` 覆盖：基座数据说「不生效」比说「会原样发送」准确得多。
 */
const looseJsonHint = computed(() => {
  if (props.language !== 'json-loose') return ''
  const text = localValue.value.trim()
  if (!text) return ''
  /*
   * 可选只对「看着是结构」的内容提示：一段裸文字（hello / 一整段话）在常量值
   * 这类不限类型的框里本来就是合法输入，不该被反复提醒。
   */
  if (props.looseHintWhenStructured && !/^[[{]/.test(text)) return ''
  return parseLooseJson(text).ok ? '' : props.looseHint || t('lowcode.jsonLooseHint')
})

const editorOptions = computed(() => {
  /*
   * 折叠只在 JSON 上有意义：基座数据 / 请求体是多层对象，折叠箭头比行号更有用；
   * JS 代码与「一行一个 key: value」的请求头都是平铺的，折起来只是干扰。
   */
  const isJson = props.language === 'json' || props.language === 'json-loose'
  return {
    minimap: { enabled: false },
    fontSize: 12,
    lineNumbers: 'on' as const,
    lineNumbersMinChars: 2,
    scrollBeyondLastLine: false,
    wordWrap: 'on' as const,
    automaticLayout: true,
    tabSize: 2,
    fontFamily: 'var(--font-mono, monospace)',
    glyphMargin: false,
    folding: isJson,
    showFoldingControls: (isJson ? 'always' : 'mouseover') as 'always' | 'mouseover',
    lineDecorationsWidth: 4,
    renderLineHighlight: 'line' as const,
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    // 原 textarea 的 placeholder 语义照搬：内容完全为空时才显示
    placeholder: props.placeholder || undefined,
    scrollbar: {
      verticalScrollbarSize: 7,
      horizontalScrollbarSize: 7,
      alwaysConsumeMouseWheel: false,
    },
    /*
     * 这里刻意**不**为放大按钮预留顶部内边距。
     *
     * 试过 `padding.top = 26` 把首行让开、按钮浮在右上角 —— 结果是整块编辑区
     * 往下推了 18px：在「模块初始化代码」这种位置靠下的编辑器上，首行直接被
     * 挤出可视范围，用户点编辑区上半部分根本落不到光标（点在了内边距上）。
     * 用一个看不见的空白带来换一个图标的位置，代价太高。
     *
     * 现在按钮放在编辑器**上方的细头栏**里（见 template），不压代码也不吃点击区。
     */
    padding: { top: 8, bottom: 8 },
    contextmenu: true,
    smoothScrolling: true,
    quickSuggestions: false,
    suggestOnTriggerCharacters: false,
    parameterHints: { enabled: false },
    // 事件代码里常有 120 字以上的单行，强制换行比横向滚动条好用
    wordWrapColumn: 200,
  }
})

watch(
  () => props.value,
  (value) => {
    // 外部改（切模块、撤销、载入页面）才覆盖本地；typing 期间两边相同，不会重置光标
    if (value !== localValue.value) localValue.value = value
  },
)

watch(
  () => props.readonly,
  (readonly) => rawEditor?.updateOptions?.({ readOnly: readonly }),
)

/**
 * 语言要手动切到实例上。
 *
 * `monaco-editor-vue3` 只在创建时把 `language` 塞进 options，之后 prop 变化不会同步
 * （它只 watch value 与 options）—— 同一个组件实例被复用时（比如基座数据从空到有内容），
 * 不切的话要么 JSON 没有折叠校验，要么 JS 被当成 JSON 整段标红。
 */
function applyLanguage(language: string) {
  const model = rawEditor?.getModel?.()
  if (model && model.getLanguageId() !== language) {
    monacoEditorApi.setModelLanguage(model, language)
  }
}

watch(
  () => props.language,
  (language) => {
    applyLanguage(language)
    /* 语言切换会改变「该不该有整行快捷键」，见 syncLineShortcuts */
    syncLineShortcuts()
  },
)

function onEditorDidMount(editor: MonacoRawEditor) {
  rawEditor = editor
  /**
   * 必须显式切语言：Monaco 默认按第一次创建时的语言校验，
   * 不切的话 `ctx.log(...)`、`() => {}` 全被标成错误，用户以为代码写坏了。
   */
  applyLanguage(props.language)
  /**
   * `monaco-editor-vue3` 只 emit change / editorDidMount / editorWillMount，
   * **没有 blur**。所以失焦提交只能自己在实例上挂
   * （`onDidBlurEditorWidget` 是 Monaco 的标准 API）。
   */
  editor.onDidBlurEditorWidget?.(onBlur)
  /* 整行删除 / 整行复制：见 registerLineShortcuts 的注释 */
  syncLineShortcuts()
}

/**
 * ⚠️ 只在 JS 编辑器上注册整行快捷键，JSON 编辑器的 ⌘D 保持 Monaco 原意。
 *
 * 理由不是「懒得判断」，而是两种内容的用户预期不一样：
 *  - 事件代码 / 初始化代码是**写代码**，删几行、复制几行是高频动作，
 *    而且旁边就摆着「快捷键」页签，写了就得真能按；
 *  - 基座数据 / 请求体是**填一份 JSON**，一个 key 常常重复出现十几次，
 *    那里真正好用的是 Monaco 默认的「⌘D 选中下一个相同的词」——
 *    批量改同一个字段名，靠的就是它。抢走反而是伤害。
 *
 * 也就是说：页签出现在哪个编辑器，快捷键就注册在哪个编辑器（与 showSnippets 同源）。
 */
function syncLineShortcuts() {
  lineShortcutDisposables.forEach((item) => item.dispose())
  lineShortcutDisposables = []
  if (!rawEditor || !showSnippets.value) return
  lineShortcutDisposables = registerLineShortcuts(rawEditor)
}

/**
 * 「以整行为单位」的两个快捷键（右侧栏「快捷键」页签里展示的就是它们）。
 *
 * ------------------------------------------------------------------ 为什么自己注册
 *
 * VS Code / Cursor 里对应的其实是两套不同的能力，而这里要的是**行**语义：
 *  - `Cmd+D` 在 Monaco 里是「把下一个相同的词也选中」（多光标），不是删行；
 *  - `⌥↘`（mac 的 Alt+Down）在 Monaco 里是「往下加一个光标」，
 *    Alt+Shift+↓ 才是复制行。
 * 用户在低代码里写十几行事件代码，真正高频的是「这几行不要了」「这几行再来一份」，
 * 而这两个动作在默认键位里都按不出来。所以按用户要的键位自己注册一份。
 *
 * ------------------------------------------------------------------ 为什么用 addAction
 *
 * 不用 window keydown：那要自己判断焦点在不在编辑器、是不是只读、输入法有没有正在
 * 上屏、要不要 preventDefault —— 每一项都漏得起。`addAction` 走 Monaco 自己的
 * keybinding 服务（动态绑定权重 1000，稳过内置的 100），并且天然带上
 * 「precondition 不成立就不触发」，只读编辑器按了等于没按。
 *
 * precondition 里的 `editorId == ...` 由 addAction 自动加，所以同一个页面上
 * N 个编辑器各注册一份也互不干扰。
 */
function registerLineShortcuts(editor: MonacoRawEditor): Array<{ dispose: () => void }> {
  if (!editor.addAction) return []
  const actions = [
    {
      id: 'lowcode.deleteSelectionLines',
      label: t('lowcode.shortcutDeleteLines'),
      keybindings: [MonacoKeyMod.CtrlCmd | MonacoKeyCode.KeyD],
      run: (instance: MonacoRawEditor) => deleteSelectionLines(instance),
    },
    {
      id: 'lowcode.copySelectionLinesDown',
      label: t('lowcode.shortcutCopyLinesDown'),
      keybindings: [MonacoKeyMod.CtrlCmd | MonacoKeyMod.Alt | MonacoKeyCode.DownArrow],
      run: (instance: MonacoRawEditor) => copySelectionLinesDown(instance),
    },
  ]
  return actions.map((action) =>
    editor.addAction!({
      id: action.id,
      label: action.label,
      /* 只读（停用的事件）时把键位让回 Monaco 默认行为，不要吞掉按键 */
      precondition: '!editorReadonly',
      keybindings: action.keybindings,
      keybindingContext: 'editorTextFocus',
      run: action.run,
    }),
  )
}

/**
 * 选区折算成**整行**范围。
 *
 * 唯一的例外是「选区正好收在下一行行首」：从第 3 行中间拖到第 5 行开头时，
 * 用户心里选的是 3–4 行，第 5 行只是鼠标越过了行首。Monaco 自己的删行 / 复制行
 * 也是这么算的，跟着它走，用户从别的编辑器过来不会有落差。
 */
function selectionLineRange(
  selection: MonacoSelectionLike,
  model: MonacoTextModel,
): { startLine: number; endLine: number } {
  const startLine = Math.max(1, Math.min(selection.startLineNumber, model.getLineCount()))
  let endLine = Math.max(startLine, Math.min(selection.endLineNumber, model.getLineCount()))
  if (endLine > startLine && selection.endColumn === 1) endLine -= 1
  return { startLine, endLine }
}

/**
 * Cmd/Ctrl+D：把选中的这几**行**整行删掉，与选区内具体选中了哪些字无关。
 *
 * 三个边界：
 *  1. 删的不是文件末尾那几行时，连「换行符」一起删 —— 只删文字会留下一片空行；
 *  2. 删到文件末尾时，改为「往前吃掉一个换行符」，否则文件末尾会多出一行空白；
 *  3. 整个文件只有一行且在删它时，直接留一个空行（编辑器不能没有行）。
 *
 * 多个光标：相邻 / 重叠的区间先合并，避免同一行被删两次（第二次会越界）。
 * 一次 `executeEdits` 提交所有区间 → 一个 Cmd+Z 就整批撤回，不会一条一条退。
 */
function deleteSelectionLines(editor: MonacoRawEditor) {
  const model = editor.getModel?.()
  if (!model || props.readonly) return
  const selections = editor.getSelections?.() ?? []
  if (!selections.length) return
  /* 空文件（只有一行且是空的）：没有东西可删，也不要留下一步空撤销 */
  if (model.getLineCount() === 1 && model.getLineMaxColumn(1) === 1) return

  const ranges = selections
    .map((selection) => selectionLineRange(selection, model))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)

  const merged: Array<{ startLine: number; endLine: number }> = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last && range.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, range.endLine)
    } else {
      merged.push({ ...range })
    }
  }

  const lineCount = model.getLineCount()
  const edits = merged.map((range) => {
    const { startLine, endLine } = range
    if (endLine < lineCount) {
      /* 末尾还有别的行：连行尾的换行一起删 */
      return {
        range: new MonacoRange(startLine, 1, endLine + 1, 1),
        text: '',
        forceMoveMarkers: true,
      }
    }
    if (startLine > 1) {
      /* 删到文件末尾：往前吃掉上一行行尾的换行符 */
      const prevMax = model.getLineMaxColumn(startLine - 1)
      return {
        range: new MonacoRange(startLine - 1, prevMax, endLine, model.getLineMaxColumn(endLine)),
        text: '',
        forceMoveMarkers: true,
      }
    }
    /* 整个文件都被选中：留一个空行 */
    return {
      range: new MonacoRange(1, 1, endLine, model.getLineMaxColumn(endLine)),
      text: '',
      forceMoveMarkers: true,
    }
  })

  const anchorLine = merged[0].startLine

  editor.pushUndoStop?.()
  editor.executeEdits?.('lowcode-delete-lines', edits)
  editor.pushUndoStop?.()

  /* 光标落在「被删的第一行现在的行首」，继续按 Cmd+D 就是删下一段 */
  const caretLine = Math.min(anchorLine, model.getLineCount())
  editor.setSelections?.([new MonacoRange(caretLine, 1, caretLine, 1)])
  commitNow()
}

/**
 * ⌥⌘↘（windows / linux 上是 Ctrl+Alt+↓）：在选中的这几**行**正下方插入一份复制。
 *
 * 与 `deleteSelectionLines` 对称：同样是整行语义，选区内选中了哪些字都不影响结果。
 * 复制完成后**保留原来的选区**（与 VS Code 一致）—— 想再复制一次直接再按一下，
 * 不用先重新选中。
 *
 * 边界：
 *  - 选中的不是最后一行：插在「下一行行首」，即复制块紧跟原块、原块之后的代码后移；
 *  - 选中的是最后一行：文件末尾没有「下一行」，改成在行尾补换行再拼，
 *    否则会插到文件外面去（Monaco 的 Range 会越界，静默失败）。
 *  - 空行也照复制（一行空行 → 再多一行空行），不做「跳过空行」的特殊处理：
 *    「与选中的具体内容无关」包括内容是空的时候。
 */
function copySelectionLinesDown(editor: MonacoRawEditor) {
  const model = editor.getModel?.()
  if (!model || props.readonly) return
  const selections = editor.getSelections?.() ?? []
  if (!selections.length) return

  const lineCount = model.getLineCount()
  const seen = new Set<string>()
  const edits: Array<Record<string, unknown>> = []

  /*
   * 从下往上处理：多个光标时，靠下的那次插入不会影响靠上那次的坐标。
   * 虽然 executeEdits 本身按「编辑前坐标」解释所有区间，但去重与可读性都更清楚。
   */
  const ranges = selections
    .map((selection) => selectionLineRange(selection, model))
    .sort((a, b) => b.startLine - a.startLine || b.endLine - a.endLine)

  for (const range of ranges) {
    const key = `${range.startLine}-${range.endLine}`
    if (seen.has(key)) continue
    seen.add(key)

    const lines: string[] = []
    for (let line = range.startLine; line <= range.endLine; line += 1) {
      lines.push(model.getLineContent(line))
    }
    const text = lines.join('\n')

    if (range.endLine < lineCount) {
      edits.push({
        range: new MonacoRange(range.endLine + 1, 1, range.endLine + 1, 1),
        text: `${text}\n`,
        forceMoveMarkers: true,
      })
    } else {
      const maxColumn = model.getLineMaxColumn(range.endLine)
      edits.push({
        range: new MonacoRange(range.endLine, maxColumn, range.endLine, maxColumn),
        text: `\n${text}`,
        forceMoveMarkers: true,
      })
    }
  }

  if (!edits.length) return

  editor.pushUndoStop?.()
  editor.executeEdits?.('lowcode-copy-lines-down', edits)
  editor.pushUndoStop?.()

  /*
   * 复制完保留原选区（不 setSelections）：用户往往要连按几次，
   * 每次都在同一块下面再插一份；把选区挪到新副本上反而让人下一按就插到别处。
   * 只补一次提交 —— 理由见 commitNow。
   */
  commitNow()
}

function onChange(value: string) {
  localValue.value = value
  // 实时模式（基座数据）：父级要立刻拿到文本去解析、更新字段提示
  if (props.liveUpdate) emit('update:value', value)
}

/** 失焦提交：期间打字不惊动父组件，避免每次按键都重算整页 */
function onBlur() {
  if (localValue.value === props.value) return
  emit('update:value', localValue.value)
}

/**
 * 立刻把编辑器里的内容提交给父级。
 *
 * 编辑器是「失焦才 commit」的（逐字提交会让父级反复重算整页），但整行删除 / 整行复制
 * 与「点一条示例插入」都是**以按钮或快捷键触发的改写**，之后焦点仍留在编辑器里，
 * 永远不会触发失焦 —— 也就是说不主动提交的话，用户按了 Cmd+D，界面上行没了，
 * 但父级拿到的那份代码还是旧的：切到别的模块再切回来，删掉的行又回来了。
 */
function commitNow() {
  const next = rawEditor?.getModel?.()?.getValue() ?? localValue.value
  localValue.value = next
  if (next !== props.value) emit('update:value', next)
}

/**
 * 把「快捷编码」里的一条插到光标处。
 *
 * 三个必须处理的细节：
 *
 * 1. **撤销栈**：不走 `localValue` 直接改文本（那会把整段代码变成一次外部覆盖，
 *    Monaco 的 undo 会失效），而是 `executeEdits` 走 Monaco 自己的编辑通道 ——
 *    用户点错了按 Cmd+Z 就能退回去。插入前 `pushUndoStop` 打一个断点，
 *    否则这次插入会和前面敲的字合并成一步撤销。
 *
 * 2. **缩进对齐**：示例是顶格写的，插到 `if (...) {` 里面时应该跟随当前行的缩进，
 *    否则一块代码插进函数体里就会「左边顶格、右边一大截」，比不插还难看。
 *    取光标所在行开头的空白，每行都补上（示例自己带的多层缩进保留）。
 *
 * 3. **首尾空行**：光标停在一行中间或行尾时直接拼会粘在已有代码后面
 *    （`const a = 1ctx.log(...)`）。所以插入内容前后各补一个换行，
 *    但光标在行首 / 空行时不再补前面的换行，避免每插一条就多出一个空行。
 */
function insertSnippet(code: string) {
  const editor = rawEditor
  const model = editor?.getModel?.()
  /* 只读（停用的事件）：插进去也不会保存，直接不响应 */
  if (props.readonly || !editor || !model || !code) return

  const position = editor.getPosition?.() ?? { lineNumber: model.getLineCount(), column: 1 }
  const lineContent = model.getLineContent(position.lineNumber) ?? ''
  /* 行首到光标之间全是空白 → 视作「独占一行」，前面不用补换行 */
  const atLineStart = lineContent.slice(0, position.column - 1).trim() === ''
  const indentMatch = /^[ \t]*/.exec(lineContent)
  const indent = indentMatch ? indentMatch[0] : ''

  const body = code
    .split('\n')
    .map((line, index) => (index === 0 || !indent ? line : indent + line))
    .join('\n')

  /*
   * 尾随换行看光标之后还有没有内容：在行尾插入时补一个，让后续代码另起一行；
   * 在文件末尾 / 空白行插入时就不补，避免文件末尾挂着一行空白。
   */
  const restOfLine = lineContent.slice(position.column - 1)
  const hasContentAfter = restOfLine.trim() !== '' || position.lineNumber < model.getLineCount()

  const text = `${atLineStart ? '' : '\n'}${body}${hasContentAfter ? '\n' : ''}`

  editor.pushUndoStop?.()
  editor.executeEdits?.('lowcode-snippet', [
    {
      range: new MonacoRange(
        position.lineNumber,
        position.column,
        position.lineNumber,
        position.column,
      ),
      text,
      forceMoveMarkers: true,
    },
  ])
  editor.pushUndoStop?.()

  /*
   * 光标落到插入内容的**末尾**（紧跟最后一行代码），而不是停在示例最前面：
   * 用户点示例是为了「有个能跑的骨架」，接着要改 key / 名字，光标在末尾更顺手。
   * 如果是「前面补了换行」那种情况，行号要往后数。
   */
  const insertedLines = text.split('\n')
  const endLine = position.lineNumber + insertedLines.length - 1
  editor.setPosition?.({
    lineNumber: endLine,
    column: insertedLines[insertedLines.length - 1].length + 1,
  })
  editor.focus?.()

  /* executeEdits 会触发 Monaco 的 change 事件 → onChange 已同步 localValue，
     这里再显式提交一次：事件代码是失焦才落盘的，而插入后焦点仍在编辑器里。 */
  commitNow()
}

/**
 * 整段替换编辑器内容（AI 助手「应用到编辑器」用）。
 *
 * 走 `executeEdits` 而不是写 `localValue`：那样这次替换才在 Monaco 的撤销栈里，
 * 用户 Cmd+Z 就能退回自己那版代码 —— 这里的代码是「边写边生效」的，
 * 静默覆盖等于让用户丢东西，而失焦才提交的父级也不会因此拿到两次提交。
 *
 * 撤销断点前后各打一次：不打的话这次整段替换会和用户之前敲的字合并成一步撤销，
 * 一按 Cmd+Z 连带把他几分钟的工作一起撤掉。
 */
function replaceAll(code: string) {
  const editor = rawEditor
  const model = editor?.getModel?.()
  if (props.readonly || !editor || !model) return
  const previous = model.getValue()
  if (previous === code) return

  editor.pushUndoStop?.()
  editor.executeEdits?.('lowcode-assist-apply', [
    {
      range: new MonacoRange(1, 1, model.getLineCount(), model.getLineMaxColumn(model.getLineCount())),
      text: code,
      forceMoveMarkers: true,
    },
  ])
  editor.pushUndoStop?.()

  /* 光标落到第一行行首：AI 改完的位置通常在上面，停在文件末尾要滚半天才能看 */
  editor.setPosition?.({ lineNumber: 1, column: 1 })
  editor.focus?.()
  /* executeEdits 会触发 change → onChange 已同步 localValue；这里补提交一次
     （事件代码是失焦才落盘的，而应用后焦点仍在编辑器里）。 */
  commitNow()
}

/**
 * 放大 / 还原。
 *
 * 刻意**不**把编辑器搬进 Teleport、也不销毁重建：只给根节点加一个
 * `position: fixed` 的类。DOM 节点原地不动，Monaco 的撤销栈、光标位置、
 * 未提交的本地文本全都保住了 —— 换成「关掉小的、开一个大的」就全丢。
 *
 * 代价是祖先链上不能有 transform / filter / will-change（那会让 fixed 退化成
 * 相对该祖先定位）。当前面板内没有这类祖先，验证脚本里也断言了浮层真的覆盖视口。
 */
function toggleExpand(next = !expanded.value) {
  if (!canExpand.value) return
  if (next === expanded.value) return
  expanded.value = next
  void relayout(next)
}

/**
 * 尺寸变了要通知 Monaco。
 *
 * `automaticLayout` 靠 ResizeObserver，理论上够用；但 fixed 切换发生在同一帧，
 * 观察器回调可能落在过渡之后，出现「编辑器还是旧尺寸、右侧一片空白」。
 * 这里 nextTick + 一帧之后各补一次 `layout()`，代价可忽略。
 *
 * 顺带把焦点交给编辑区，且**只在放大时**：
 *
 * 点「放大」的那一下，那个按钮紧接着就被 `v-if` 摘掉了，焦点随之落回 `<body>`。
 * 此时编辑器里明明摆着光标，用户直接敲键盘却一个字都进不去，得先用鼠标在
 * 编辑区再点一次 —— 而这个按钮存在的意义正是「少点几下」。
 * 键盘用户更彻底：用 Tab 聚焦按钮、回车放大之后，焦点丢失意味着整条键盘路径断掉。
 *
 * 还原时**不**抢焦点是有意的：还原往往是为了回去看下面的面板（改属性、看告警），
 * 把焦点塞回编辑器会让紧接着的 Tab 落在代码里而不是下一个控件上。
 * 而且 `focus()` 会把右栏滚回编辑器的位置，刚想往下看就被拽回去了。
 */
async function relayout(shouldFocus = false) {
  await nextTick()
  rawEditor?.layout?.()
  if (shouldFocus) rawEditor?.focus?.()
  window.setTimeout(() => {
    rawEditor?.layout?.()
    /*
     * 60ms 后这次补 focus 要确认「还在放大态」：
     * 用户完全可能在放大后又立刻按了 Esc / 点了遮罩（尤其是误点）。
     * 那时再 focus 一次，刚回到小窗就被拽回编辑器，还顺手滚动了一下右栏。
     */
    if (shouldFocus && expanded.value) rawEditor?.focus?.()
  }, 60)
}

function collapse() {
  toggleExpand(false)
}

/** Esc 还原：浮层把整个面板盖住了，得给一个不用瞄准叉号的出口 */
function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !expanded.value) return
  /*
   * 快捷编码的搜索框里按 Esc 不该把整个浮层关掉：用户刚在搜东西，
   * 一下把编辑器还原了就得重新放大、重新滚动到那段代码。
   * 交给搜索框自己处理（type=search 在部分浏览器里会清空内容）。
   */
  const target = event.target as HTMLElement | null
  if (target?.closest?.('.lc-snip-search')) return
  /*
   * AI 助手栏正停在「查看代码」详情视图里、或者有一块 diff 正全屏：
   * 这一次 Esc 只退这一层，不折叠浮层。必须排在下面输入框那条判断**之前** ——
   * 全屏按钮是 `mousedown.prevent` 打开的，焦点还留在输入框里，
   * 先判 `.lc-ai-compose` 的话这一下 Esc 会被输入框吃掉，全屏就退不出来了。
   */
  if (assistPaneRef.value?.handleEscape?.()) {
    event.stopPropagation()
    return
  }
  /*
   * AI 助手那一列里的输入框同理：用户可能正写到一半，突然把浮层关了就得
   * 重新放大、重新描述一遍要求。让它自己处理 Esc。
   */
  if (target?.closest?.('.lc-ai-compose')) return
  event.stopPropagation()
  collapse()
}

watch(expanded, (value) => {
  if (value) window.addEventListener('keydown', onWindowKeydown, true)
  else window.removeEventListener('keydown', onWindowKeydown, true)
})

/**
 * 卸载前补一次提交。
 *
 * 编辑器是「失焦才 commit」的，而切换页签（页面 ↔ 数据源 ↔ JSON）或切作用域
 * （模块属性 ↔ 页面设置）会把整个面板 unmount —— 这时代码还没失焦，最后那几行
 * 编辑就白打了。事件面板不会有这个问题吗？会，只是在事件面板里顺序上更容易
 * 先失焦；这里统一兜住，两种用法都不丢字。
 */
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown, true)
  /* 两个整行快捷键的 addAction 必须一起销毁，理由见 lineShortcutDisposables */
  lineShortcutDisposables.forEach((item) => item.dispose())
  lineShortcutDisposables = []
  if (localValue.value !== props.value) emit('update:value', localValue.value)
})
</script>

<template>
  <!--
    放大时多两个兄弟节点：遮罩 + 浮层自身。
    遮罩挡住面板其余部分（点一下也还原），浮层是同一个 .lc-code-editor 加类。
  -->
  <div v-if="expanded" class="lc-code-editor-mask" @click="collapse" />

  <!--
    放大时留一块等高的占位：根节点变成 fixed 后脱离文档流，父级会瞬间塌陷，
    整块面板在遮罩底下跳一下（滚动位置也会跟着动）。占位不参与视觉，
    只是让还原前后父级高度一致。
  -->
  <div
    v-if="expanded"
    class="lc-code-editor-spacer"
    :style="{ height: `${height}px` }"
    aria-hidden="true"
  />

  <div
    class="lc-code-editor"
    :class="{ 'is-expanded': expanded }"
    :style="expanded ? undefined : { height: `${height}px` }"
    v-bind="$attrs"
  >
    <div v-if="expanded" class="lc-code-editor-bar">
      <span class="lc-code-editor-bar-title">{{ surfaceLabel }}</span>
      <span class="lc-code-editor-bar-hint">{{ t('lowcode.codeExpandedHint') }}</span>
      <button
        type="button"
        class="lc-code-editor-close"
        :title="t('lowcode.codeCollapse')"
        :aria-label="t('lowcode.codeCollapse')"
        @click="collapse"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>

    <div class="lc-code-editor-main">
      <div class="lc-code-editor-surface">
        <MonacoEditor
          :value="value"
          :language="language"
          theme="vs"
          :options="editorOptions"
          @change="onChange"
          @editor-did-mount="onEditorDidMount"
        />
      </div>

      <!--
        快捷编码：只在放大态、且是 JS 代码时出现。
        JSON / 请求头不挂它 —— 那两类没有 ctx 可用，列出来只会误导。
        只读（停用的事件）也不挂：点了插不进去，等于一排死按钮。
      -->
      <LowCodeSnippetPane
        v-if="expanded && showSnippets && !readonly"
        :scope="snippetScope"
        @insert="insertSnippet"
      />

      <!--
        AI 助手：放大态最右一列。整段替换走 replaceAll（executeEdits，可撤销），
        发给模型的是 localValue —— 此刻编辑器里的内容，而不是已落盘的那份。
      -->
      <LowCodeCodeAssistPane
        v-if="expanded && showAssist"
        ref="assistPaneRef"
        :code="localValue"
        :surface="assistSurface"
        :label="label"
        :storage-key="assistKey"
        @apply="replaceAll"
      />
    </div>
  </div>

  <!--
    放大按钮放在编辑器**外面**（根节点之外的兄弟行），这是踩过两次坑后的结论：

    ① 浮在右上角 → 压在首行末尾（长行折行的落点）上，靠隐藏来避让就没人发现它；
    ② 放在编辑器顶部的头栏里 → Monaco 整体下移 18px，所有「点编辑器上沿」的坐标
       交互（键盘/测试/用户习惯性点击）全部错位。

    做成下方独立一行，Monaco 的几何位置与没有这个按钮时完全一致。
  -->
  <div v-if="canExpand && !expanded" class="lc-code-editor-toolbar">
    <button
      type="button"
      class="lc-code-editor-expand"
      :title="t('lowcode.codeExpand')"
      :aria-label="t('lowcode.codeExpand')"
      @click="toggleExpand(true)"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M4 9V4h5" />
        <path d="M20 15v5h-5" />
        <path d="M4 4l6 6" />
        <path d="M20 20l-6-6" />
      </svg>
      <span>{{ t('lowcode.codeExpand') }}</span>
    </button>
  </div>

  <!--
    轻提示放在编辑器外面而不是塞进高度固定的根节点里：
    根节点是 `height: 96px` 这种定高，塞进去会把最后一行代码挤掉（还会冒出竖向滚动条）。
    作为兄弟节点往下排，提示出现 / 消失时父级自然增高，Monaco 由 automaticLayout 跟着重排。
  -->
  <p v-if="looseJsonHint && !expanded" class="lc-code-editor-hint">{{ looseJsonHint }}</p>
</template>

<style scoped>
.lc-code-editor {
  position: relative;
  width: 100%;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}

.lc-code-editor:focus-within {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.16);
}

/*
 * 放大态的占位块：只为「父级高度不跳」而存在，本身不可见、不可点。
 * 用 flex: 0 0 auto + height 由内联样式给，与原来的编辑器完全等高。
 */
.lc-code-editor-spacer {
  flex: 0 0 auto;
  width: 100%;
  pointer-events: none;
}

/*
 * 编辑区本体：撑满根节点，放大后由标题栏让出高度
 */
.lc-code-editor-surface {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
}

/*
 * 「编辑区 +（放大态）快捷编码」这一行。
 *
 * 平时只有编辑区，占满整个高度 —— 所以这里必须显式给 height: 100%，
 * 否则中间多出的这一层会让 `.lc-code-editor-surface` 的 height: 100%
 * 失去参照（百分比高度需要父级有确定高度），小窗里 Monaco 会塌成 0 高。
 * 放大态由下面的规则改成 flex: 1 + 横向 flex 布局。
 */
.lc-code-editor-main {
  display: flex;
  height: 100%;
  min-height: 0;
}

.lc-code-editor-main .lc-code-editor-surface {
  flex: 1;
  min-width: 0;
}

/* 放大的工具行：与编辑器同宽、右对齐，只占自己那一行 */
.lc-code-editor-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-top: 3px;
}

/*
 * `json-loose` 的轻提示（「看着不像 JSON，仍按原文发送」）。
 *
 * 刻意做成一行小灰字而不是红字 / 图标：它不是错误，只是「你确定吗」的提醒 ——
 * 请求体里写 `{{变量}}`、只写一半、或者干脆写 form 编码都是合法的配置方式。
 * 颜色用 --text-faint，层级压在编辑器之下，不抢代码的注意力。
 */
.lc-code-editor-hint {
  margin: 4px 0 0;
  padding: 0 2px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-faint);
}

/*
 * 放大态：90vw × 90vh 居中。
 *
 * 用 fixed 而不是把节点搬去 Teleport —— 见脚本里 toggleExpand 的注释，
 * 搬节点会丢撤销栈与光标，还会让 Monaco 重建一次。
 * z-index 3000 与「AI 生成」弹窗同级：它必须盖住右栏、画布与顶栏。
 */
.lc-code-editor.is-expanded {
  position: fixed;
  top: 5vh;
  left: 5vw;
  width: 90vw;
  height: 90vh;
  z-index: 3001;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border-color: var(--primary);
  box-shadow: 0 28px 70px rgba(30, 26, 22, 0.32);
  overflow: hidden;
}

.lc-code-editor.is-expanded .lc-code-editor-main {
  flex: 1;
  min-height: 0;
  height: auto;
}

.lc-code-editor.is-expanded .lc-code-editor-surface {
  flex: 1;
  min-height: 0;
  height: auto;
}

.lc-code-editor-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: rgba(30, 26, 22, 0.36);
}

/* ---------- 放大态标题栏 ---------- */

.lc-code-editor-bar {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  flex: 0 0 auto;
  padding: 0.45rem 0.5rem 0.45rem 0.7rem;
  border-bottom: 1px solid var(--border);
  background: var(--surface-raised);
}

.lc-code-editor-bar-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-code-editor-bar-hint {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.lc-code-editor-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 1.7rem;
  height: 1.7rem;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition:
    color var(--transition-fast),
    border-color var(--transition-fast),
    background var(--transition-fast);
}

.lc-code-editor-close svg {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
}

.lc-code-editor-close:hover {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}

/* ---------- 编辑区下方的放大按钮 ---------- */

/*
 * 常驻可见，带文字（「放大编辑」）。
 *
 * 位置在编辑器**下方**、根节点之外的一行里：
 *  - 不压代码（浮在右上角会挡住首行末尾，长行折行正好落在那里）；
 *  - 不移动 Monaco（放进编辑器顶部头栏会让 Monaco 整体下移，点编辑器上沿的
 *    坐标交互全部错位）。
 * 图标右侧带文字，比孤零零一个图标更容易被认出来。
 */
.lc-code-editor-expand {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-xs);
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition:
    color var(--transition-fast),
    border-color var(--transition-fast),
    background var(--transition-fast);
}

.lc-code-editor-expand svg {
  width: 10px;
  height: 10px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.lc-code-editor:hover + .lc-code-editor-toolbar .lc-code-editor-expand,
.lc-code-editor:focus-within + .lc-code-editor-toolbar .lc-code-editor-expand {
  color: var(--text-muted);
}

.lc-code-editor-expand:hover,
.lc-code-editor-expand:focus-visible {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  color: var(--primary-hover);
  transform: none;
}
</style>

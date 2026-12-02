/**
 * 「选中文本 → 交给右侧办公助手直接执行」的预制写作提示词。
 *
 * 只放**指令模板**，不放界面文案：动作名走 i18n（`document.writingPreset*`），
 * 因为浮层按钮与会话记录用的是同一个名字，两处各写一份迟早会对不上。
 *
 * 提示词口径与主进程的文档助手系统提示词对齐（见 electron/documents/chat.ts）：
 * 需要改正文时输出「唯一的 ```markdown 代码块 + 完整文档」。这样落库后
 * 「是否确定修改？→ 确定」那条通路可以原样复用，不必为选区改写另建一套应用逻辑 ——
 * 正文真源始终只有一份，改动也仍然由模型对着当前正文自行落笔。
 */

export interface DocumentWritingPreset {
  /** 稳定标识：事件透传与会话记录都用它，不用文案做键 */
  key: string
  /** i18n 键（不含 `document.` 前缀），同时用作浮层按钮与会话记录标题 */
  labelKey: string
  /** 由选中文本构造本轮下发指令 */
  buildPrompt: (selection: string) => string
}

/** 浮层下发的一笔写作指令：动作标识 + 当前选中的原文 + 已经拼好的下发指令。 */
export interface DocumentWritingPresetRequest {
  /** 命中的预制指令 key */
  key: string
  /** 选中的原文（会话记录与调试用，助手只读 prompt） */
  selection: string
  /** 真正下发给模型的指令（由 buildPrompt 生成） */
  prompt: string
  /** 写入会话记录的用户消息：动作名 + 原文，避免把整段指令贴进对话 */
  recordContent: string
}

/**
 * 选中内容的边界标记。
 *
 * 刻意不用 ``` 围栏包裹选中内容：用户选中的很可能就是一段代码（自带 ```），
 * 围栏会被内层反引号提前闭合，模型就分不清「哪里是选区」了。
 */
function quoteSelection(selection: string): string {
  return ['【选中内容开始】', selection, '【选中内容结束】'].join('\n')
}

/**
 * 「会改正文」的那几条指令共用的落地约束。
 *
 * 抽出来是为了口径一致：写回正文的动作都由同一句约束收口，
 * 免得某一条漏写「其余保持原样」，模型顺手把整篇重写一遍。
 */
const KEEP_REST = [
  '只改动这段选中内容，文档其余部分（标题层级、其它段落、格式）必须原样保留，不要引入选中内容里没有的新事实。',
  '然后输出修改后的完整文档，放在唯一的 ```markdown 代码块里；代码块之前用一句话说明你改了什么。',
].join('\n')

export const DOCUMENT_WRITING_PRESETS: DocumentWritingPreset[] = [
  {
    key: 'polish',
    labelKey: 'writingPresetPolish',
    buildPrompt: (selection) => [
      '请润色下面这段选中内容：保持原意，让表达更通顺、准确、自然，去掉生硬的措辞与冗余。',
      KEEP_REST,
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'proofread',
    labelKey: 'writingPresetProofread',
    buildPrompt: (selection) => [
      '请检查并修正下面这段选中内容里的错别字、标点与语病；没有问题的地方不要改动，也不要顺手润色其它句子。',
      KEEP_REST,
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'shorten',
    labelKey: 'writingPresetShorten',
    buildPrompt: (selection) => [
      '请精简下面这段选中内容：在不丢关键信息的前提下压缩篇幅，去掉冗余修饰与重复表述。',
      KEEP_REST,
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'expand',
    labelKey: 'writingPresetExpand',
    buildPrompt: (selection) => [
      '请扩写下面这段选中内容：补充必要的细节、例子或解释，保持原有的语气与结构，不要编造事实。',
      KEEP_REST,
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'translate',
    labelKey: 'writingPresetTranslate',
    buildPrompt: (selection) => [
      '请翻译下面这段选中内容：原文是中文就译成英文，原文是英文就译成中文，保持 Markdown 结构与术语的一致性。',
      KEEP_REST,
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'explain',
    labelKey: 'writingPresetExplain',
    buildPrompt: (selection) => [
      '请解释下面这段选中内容：先说清它表达了什么，再点出其中的关键概念、前提与结论。',
      '这一条**不要改动文档正文**，直接用 Markdown 回答即可，不要输出整篇文档。',
      quoteSelection(selection),
    ].join('\n\n'),
  },
  {
    key: 'review',
    labelKey: 'writingPresetReview',
    buildPrompt: (selection) => [
      '请评审下面这段选中内容：从逻辑、结构、表达三方面指出具体问题，并给出可以直接采用的修改建议（用列表列出）。',
      '这一条**不要改动文档正文**；如果你认为必须改，只说明「改哪里、怎么改」。',
      quoteSelection(selection),
    ].join('\n\n'),
  },
]

/** 取一条预制指令；未知 key 返回 undefined（界面与助手两侧共用同一份表）。 */
export function findDocumentWritingPreset(key: string): DocumentWritingPreset | undefined {
  return DOCUMENT_WRITING_PRESETS.find((preset) => preset.key === key)
}

/**
 * 「修复兼容」：富文本门禁不合格时，把这篇 Markdown 交给右侧办公助手做一轮
 * **只改语法、不改内容**的修复。
 *
 * ## 为什么需要它
 * 门禁（`auditDocumentMarkdownFidelity`）只做**判定**，不提供出路：文档一旦不合格，
 * 用户只能自己去找出「哪个语法让富文本往返不幂等」，再手工改写。而实测触发点相当隐蔽 ——
 * 例如「列表项里缩进的围栏代码块」会让紧随其后的段落里的行内代码与加粗被**反复转义**
 * （一轮 ``` `x` ``` → 二轮 `\\\`x\\\``），文档因此在源码模式里被永久锁住，
 * 用户看到的只是「这篇文档含有富文本模式无法无损表达的语法」。
 *
 * ## 为什么「定位」放在本地、「改写」交给模型
 *  - 定位是**确定性**的：解析出文档树、再比对一轮往返的结果，就能算出
 *    「第 10 行：列表项里缩进了围栏代码块」「第 13 行：行内标记往返后多出转义」；
 *  - 改写要**理解语义**（这段说明该拆成两段、还是并成列表项里的一行），只有模型能做。
 *
 * 因此这里把定位结果写进指令，模型不必盲猜；改完后再由**同一个门禁**复核
 * （见 `DocumentAssistantPane` 的 `verifyCompat`）—— 不合格就不写回正文，
 * 避免「修了半天，落库的是一份更差的文本」。
 *
 * ## 与 `document-writing-presets` 的分工
 * 那边是「选中一段文本 → 交给助手处理」，输入是 selection，输出允许只给建议；
 * 这边是「整篇文档 → 修语法」，输入是全文，且**必须返回完整文档**才算完成。
 * 两者的输入口径与验收方式都不同，故单独成文件，不往 preset 表里塞一条。
 */
import {
  getDocumentMarkdownManager,
  parseDocumentMarkdown,
  type DocumentRichFidelity,
} from './document-rich-extensions'

/** 症状类别：决定指令里给出的**具体修法**。 */
export type DocumentCompatSymptomKind =
  | 'fenced-code-in-list-item'
  | 'raw-html-in-list-item'
  | 'raw-html'
  | 'escape-growth'

/**
 * 「修复兼容」一轮的结果（界面据此提示用户）。
 *
 * 放在这里而不是组件里：它要跨 `DocumentAssistantPane`（产出结论）与
 * `DocumentPanel`（展示提示）两个组件传递，组件之间传类型会把两个 .vue 绑在一起。
 */
export interface DocumentCompatRepairOutcome {
  /** 是否已把修复后的正文写回文档 */
  applied: boolean
  /**
   * 未写回的原因（已写回时为 undefined）：
   *  - `no-document`：没有打开的文档；
   *  - `busy`：助手正在跑上一轮；
   *  - `no-model`：没有可用模型；
   *  - `empty`：模型没给出完整的修复后文档；
   *  - `truncated`：取回的「完整文档」明显短于原文（多半是被文档内层围栏截断了）；
   *  - `still-ineligible`：改完仍未通过门禁；
   *  - `failed`：请求本身失败；
   *  - `aborted`：用户点了停止。
   */
  failure?:
    | 'no-document'
    | 'busy'
    | 'no-model'
    | 'empty'
    | 'truncated'
    | 'still-ineligible'
    | 'failed'
    | 'aborted'
  /** 仍不合格时的原因（门禁给出的那条；`eligible` 表示此刻其实已经合格） */
  reason?: string
  /** 本地定位到的病灶（模型没改好时，用它告诉用户到底卡在哪） */
  symptoms?: DocumentCompatSymptom[]
}

export interface DocumentCompatSymptom {
  kind: DocumentCompatSymptomKind
  /** 1 起行号（`unstable` 之外的定位都以当前正文为准） */
  line: number
  /** 该行原文（截断后），让模型能一眼找到位置 */
  sample: string
}

/** 行首列表标记（无序 `- * +` 或有序 `1.` / `1)`）。 */
const LIST_MARKER_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+/
/** 围栏代码块的开 / 闭标记（缩进量用来判断它是否嵌在列表项里）。 */
const FENCE_RE = /^(\s*)(`{3,}|~{3,})/
/** Markdown 里的可转义字符：往返不稳定时，这些位置会被反复加反斜杠。 */
const ESCAPABLE_RE = /\\[\\`*_~[\]{}()#+\-.!|<>]/g

/** 症状引用的原文片段上限：指令里只需要「找到这一行」，不需要整行贴进去。 */
const SYMPTOM_SAMPLE_MAX = 120

function trimSample(line: string): string {
  const text = line.trim()
  return text.length > SYMPTOM_SAMPLE_MAX ? `${text.slice(0, SYMPTOM_SAMPLE_MAX)}…` : text
}

function countEscapes(line: string): number {
  return line.match(ESCAPABLE_RE)?.length ?? 0
}

/**
 * 扫描「属于列表项的行」。
 *
 * 用一个缩进栈表示当前所处的列表项层级：列表标记行把自己的缩进压栈，
 * 之后的非空行只要缩进**大于**栈顶，就认为它还在这个列表项里；
 * 缩进退回到栈顶以内即出栈。围栏行同样参与出栈判定，
 * 这样「顶层的 ``` 」不会被上面那个残留的列表项误判成「列表项里的代码块」。
 *
 * 注意列表标记**自己那一行**也算「在列表项里」：`- 第一行<br>第二行` 里的 HTML
 * 就是列表项内容，按顶层 HTML 报出来会让修法（挪出列表）指错方向。
 */
function scanListScopes(markdown: string) {
  const lines = markdown.split('\n')
  const stack: number[] = []
  let fence: string | null = null
  /** fence 行的缩进（闭合判定不关心，但症状定位要用） */
  let fenceIndent = 0
  const insideListItem = () => stack.length > 0

  const visit = (index: number, onLine: (line: string, indent: number, inList: boolean, inFence: boolean) => void) => {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const fenceMatch = FENCE_RE.exec(line)
      if (fence) {
        if (fenceMatch && fenceMatch[2][0] === fence[0] && fenceMatch[2].length >= fence.length) {
          fence = null
          continue
        }
        onLine(line, fenceIndent, insideListItem(), true)
        continue
      }
      if (fenceMatch) {
        fenceIndent = fenceMatch[1].length
        // 先按缩进出栈：顶层围栏不该被上一个列表的身份污染。
        while (stack.length && fenceIndent <= stack[stack.length - 1]) stack.pop()
        fence = fenceMatch[2]
        onLine(line, fenceIndent, insideListItem(), true)
        continue
      }
      if (!line.trim()) continue
      const listMatch = LIST_MARKER_RE.exec(line)
      if (listMatch) {
        const indent = listMatch[1].length
        while (stack.length && indent <= stack[stack.length - 1]) stack.pop()
        stack.push(indent)
        onLine(line, indent, true, false)
        continue
      }
      const indent = line.length - line.trimStart().length
      while (stack.length && indent <= stack[stack.length - 1]) stack.pop()
      onLine(line, indent, insideListItem(), false)
    }
    return index
  }
  return { visit }
}

/**
 * 定位「往返后会被改写」的可见病灶。
 *
 * 两类信号，都是确定性的：
 *  1. **结构信号** —— 列表项里嵌了围栏代码块。这是实测中最常见的触发点；
 *  2. **往返信号** —— 原文与「一轮往返结果」逐行比对，某行的转义反斜杠变多了，
 *     说明这一行的内联标记无法稳定表达（一轮 `\`` → 二轮 `\\\`` 就是从这里长出来的）。
 *
 * 行数不一致时不做逐行对齐（那说明往返真的改了结构，行号对不上，硬比会给出错位的行号）。
 */
export function collectDocumentCompatSymptoms(
  markdown: string,
  fidelity: DocumentRichFidelity,
): DocumentCompatSymptom[] {
  const symptoms: DocumentCompatSymptom[] = []
  if (markdown.trim()) {
    const { visit } = scanListScopes(markdown)
    let fenceInList: DocumentCompatSymptom | null = null
    visit(0, (line, _indent, inList, inFence) => {
      // 一行里可能同时命中多条，但一类症状只报**第一处**：指令是给人读的，
      // 同一形态重复十遍只会淹没真正要改的地方。
      if (inFence && inList && !fenceInList) {
        fenceInList = { kind: 'fenced-code-in-list-item', line: 0, sample: trimSample(line) }
      }
    })
    if (fenceInList) symptoms.push(fenceInList)
  }
  if (!fidelity.eligible && fidelity.reason === 'unsupported-html') {
    const { visit } = scanListScopes(markdown)
    let htmlInList: DocumentCompatSymptom | null = null
    let htmlTop: DocumentCompatSymptom | null = null
    let line = 0
    visit(0, (text, _indent, inList) => {
      line += 1
      if (/[<][a-zA-Z!/]/.test(text)) {
        if (inList && !htmlInList) htmlInList = { kind: 'raw-html-in-list-item', line, sample: trimSample(text) }
        else if (!inList && !htmlTop) htmlTop = { kind: 'raw-html', line, sample: trimSample(text) }
      }
    })
    const picked = htmlInList ?? htmlTop
    if (picked) symptoms.push(picked)
  }

  // 结构信号一定要打上**真实行号**（上面的 visit 回调拿不到下标，这里补一次）。
  for (const symptom of symptoms) {
    if (!symptom.line) symptom.line = locateLine(markdown, symptom.sample)
  }

  if (fidelity.eligible) return symptoms

  const growth = findEscapeGrowth(markdown)
  if (growth) symptoms.push(growth)
  return symptoms
}

function unescapeLine(line: string): string {
  return line.replace(/\\(.)/g, '$1').trim()
}

/**
 * 找出「往返后转义变多」的第一行。
 *
 * 刻意**不按行号对齐**（`before[i]` vs `after[i]`）：往返本身会改动结构
 * （例如把嵌套代码块抽出来），行数一变，按下标比就会指到错行 —— 给模型的行号
 * 一旦错位，比不给更难排查。这里改成按「去掉转义后的正文」配对：
 * 同一段文字无论落在第几行都能对上，对上之后再比反斜杠数量。
 */
function findEscapeGrowth(markdown: string): DocumentCompatSymptom | null {
  const manager = getDocumentMarkdownManager()
  let firstPass: string
  try {
    // 与门禁 / 富文本挂载同一个解析口径（含补齐空列表项），否则比出来的转义增长会失真。
    firstPass = manager.serialize(parseDocumentMarkdown(markdown))
  } catch {
    return null
  }
  /** 去掉转义后的正文 → 该段在往返结果里的转义数 */
  const after = new Map<string, number>()
  for (const line of firstPass.split('\n')) {
    const key = unescapeLine(line)
    if (!key) continue
    after.set(key, Math.max(after.get(key) ?? 0, countEscapes(line)))
  }
  const lines = markdown.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const key = unescapeLine(lines[i])
    if (!key) continue
    const grown = after.get(key)
    if (grown !== undefined && grown > countEscapes(lines[i])) {
      // 只报第一处：它几乎总是与结构信号同一处病灶的另一面表现，
      // 同一形态重复十遍只会淹没真正要改的地方。
      return { kind: 'escape-growth', line: i + 1, sample: trimSample(lines[i]) }
    }
  }
  return null
}

/** 按片段文本反查行号（找不到返回 0，指令里就不写行号）。 */
function locateLine(markdown: string, sample: string): number {
  if (!sample) return 0
  const needle = sample.replace(/…$/, '').trim()
  if (!needle) return 0
  const lines = markdown.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith(needle.slice(0, 40))) return i + 1
  }
  return 0
}

/**
 * 修复版至少保留原文多少比例的可见文本。
 *
 * 取 0.8：修语法只**挪结构**，可见文本量几乎不变（实测的推荐修法是 ±0%）。
 * 阈值留出余量是因为「把列表项并成一行」这类修法会顺手吃掉几个换行与缩进，
 * 但只要模型真的在处理整篇文档，就不可能掉到 80% 以下。
 */
const REPAIR_MIN_KEEP_RATIO = 0.8

/**
 * 取出「可见文本」：用于比对修复前后有没有丢内容。
 *
 * 去掉的只有 Markdown 记号（围栏行、行首列表标记、强调 / 行内代码的符号），
 * **代码块里的正文保留** —— 它是内容，不能在比对里被当作标记抹掉。
 */
function visibleText(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !FENCE_RE.test(line))
    .join('\n')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[`*_~#>|\\]/g, '')
    .replace(/\s+/g, '')
}

/**
 * 修复版是不是**完整**的文档（而不是被代码围栏截断的残片）。
 *
 * ## 为什么必须有这条校验
 * 指令要求模型「把修复后的完整文档放在唯一的 ```markdown 代码块里」，而**文档自己本来就含
 * 代码块**。模型若用三个反引号包整篇，会话侧的围栏状态机（CommonMark 语义）会在文档内层
 * 那个 ``` 处提前闭合 —— 我们拿到的「文档」就只剩前半截。
 *
 * 危险之处在于：**残片往往更容易合格**。被截断的正是「列表项里嵌了围栏代码块」那一段，
 * 截掉之后剩下的文本自然能通过门禁，于是校验通过、残片落库，用户的正文被**静默截断**。
 * 这是比「修不好」严重得多的事故（修不好只是没效果，截断是丢内容），所以要在写回前
 * 用「可见文本量」把它拦住。
 *
 * 严格来说这里判不出「截断」与「模型真的删了半篇」的区别，但两者都不该写回正文，
 * 提示也都落在「模型没给出完整文档」这同一句话上。
 */
export function isDocumentCompatRepairComplete(original: string, repaired: string): boolean {
  const before = visibleText(original)
  if (!before) return true
  return visibleText(repaired).length >= before.length * REPAIR_MIN_KEEP_RATIO
}

/** 每类症状对应的**具体修法**（口径统一在这里，指令正文只做拼装）。 */
const SYMPTOM_RECIPE: Record<DocumentCompatSymptomKind, string> = {
  'fenced-code-in-list-item':
    '列表项里嵌了围栏代码块（``` 带缩进）。这种结构会让同一个列表项里、代码块**之后**的段落中的行内代码与加粗被反复转义。修法二选一：把这个代码块移到列表之外（顶格，与列表同级）并把说明文字也放回顶层段落；或者把这条说明并成列表项里的一行，命令用行内反引号表示。',
  'raw-html-in-list-item':
    '列表项里出现了原始 HTML 标签。富文本的文档结构无法表达 HTML，往返时标签会被转义甚至丢掉。修法：改成等价的 Markdown 写法（`<br>` 换行改成拆成两段或用行尾两个空格换行，`<img src="x">` 改成 `![说明](x)`），或者把整条说明移出列表项、用纯文本描述。',
  'raw-html':
    '正文里有原始 HTML 标签。它无法用富文本的文档结构表达，往返会被转义或丢失。修法：换成等价的 Markdown 写法（见上一条的几种情形）。',
  'escape-growth':
    '这一行的行内标记（行内代码、加粗等）在一轮往返后多出了转义反斜杠，说明它所在的结构无法稳定表达。通常把它从「嵌了代码块的列表项」里挪出来即可消失。',
}

/**
 * 组装下发给办公助手的修复指令。
 *
 * 三条约束缺一不可：**只改语法不改内容**、**给出可核对的具体位置**、**必须返回完整文档**
 * （最后一条与文档助手的系统提示词对齐，这样「是否确定修改」那条既有通路原样可用）。
 */
export function buildDocumentCompatRepairPrompt(
  markdown: string,
  fidelity: DocumentRichFidelity,
): string {
  const reason = fidelity.eligible ? 'unstable' : fidelity.reason
  const detail = !fidelity.eligible && 'detail' in fidelity && fidelity.detail ? fidelity.detail : ''
  const symptoms = collectDocumentCompatSymptoms(markdown, fidelity)

  const found = symptoms.length
    ? symptoms.map((symptom) => {
        const where = symptom.line ? `第 ${symptom.line} 行` : '文中一处'
        return `- ${where}：${SYMPTOM_RECIPE[symptom.kind]}\n  （原文片段：${symptom.sample}）`
      })
    : ['- 未能在本地定位到具体位置，请通读全文，找出「往返后会被改写」的语法。']

  return [
    '请修复我这篇文档的 Markdown 语法，让它在「富文本编辑」与「源码（Markdown）编辑」两种模式之间可以无损互相切换。',
    '',
    '这是一次**纯语法修复**，不是写作任务，请严格遵守：',
    '1. 文字内容一字不改：措辞、标点、数字、链接、代码、表格里的文本都必须原样保留，不许增删或润色。',
    '2. 只调整 Markdown 结构 / 语法，让下面的问题消失。',
    '3. 不要重排整篇文档，不要改动标题层级，不要「顺手」统一格式。',
    '4. 如果某个问题按上面的修法必须挪动文字位置，宁可选择对内容改动最小的那种修法。',
    '',
    `系统判定当前文档不适合富文本模式，原因：${reason}${detail ? `（${detail}）` : ''}。`,
    '',
    '系统定位到的具体问题：',
    ...found,
    '',
    /*
     * 围栏长度必须**长于**文档里出现的任何反引号串，且必须带 `markdown` 标记。
     *
     * 长度：这篇文档之所以不合格，常见原因就是它自己含 ``` 代码块。若仍要求用三个反引号包整篇，
     * 我方解析出的「文档」会在内层 ``` 处提前闭合，只剩前半截 —— 而残片往往还「更容易合格」，
     * 于是用户的正文会被静默截断。
     *
     * 标记：会话侧的围栏状态机（`splitAssistantMessage`）只把「带 markdown / md 标记的围栏行」
     * 当作文档块开启行（`DOC_FENCE_OPEN_RE`）。写成裸 ```` 时整条回复会被当成普通回答，
     * 取正文的那一步就会退化成「整段兜底」—— 连你的前言一起写进用户文档。
     */
    '然后输出修复后的**完整文档**：整篇放进一个四反引号、带 markdown 标记的代码块里',
    '（开启行写成 ` ````markdown `，收尾行写成 ` ```` `）；这样文档里原有的 ``` 代码块不会与它冲突，',
    '也能被正确识别为「要写回正文的文档」。代码块之前用一句话说明你改了哪几处。',
  ].join('\n')
}

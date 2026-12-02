import { diffLines } from 'diff'

/**
 * 「AI 助手」给出的代码 vs 发请求时编辑器里那一版：算行级 diff。
 *
 * 为什么单独一份而不是直接用 agent 的 DiffView：
 *  - DiffView 吃的是 unified patch 文本，解析的是 `@@` / `+++` 这种行首标记；
 *    我们这里是「两段代码」，用 `createTwoFilesPatch` 拼一份 patch 再解回来纯属绕路；
 *  - DiffView 还带着「打开 VS Code / Cursor / 内置编辑器」的右键菜单与 ⌘F 搜索，
 *    在一个 240~330px 宽的侧栏里既点不下也没意义（而且它没有工作区路径）。
 *
 * 行数与删/加统计用 `diffLines` 的 `count`：自己按 `\n` 数会漏掉「最后一行没有换行符」
 * 这一档，`ignoreNewlineAtEof` 打开的正是这一档。
 *
 * 两种读法：
 *  - `buildCodeDiffRows`（折叠）：未改动的长段折成一行「省略 N 行」，
 *    用在气泡里那块窄的「本次改动」——一句话改完之后只关心动了哪两行；
 *  - `buildHunkCodeDiffRows`（全量 + hunk 头）：`@@ -a,b +c,d @@` 分段、每段
 *    前后留 3 行上下文，用在「查看代码」那块宽一点的 diff 面板里，
 *    读法对齐 agent 的 DiffView（那里也是 hunk 分段 + 左缘「AI 改」标记）。
 */

export type CodeDiffRow = {
  key: number
  kind: 'add' | 'remove' | 'context' | 'gap' | 'hunk'
  text: string
  /** 删除行的旧行号；新增行为空 */
  oldNo: number | null
  /** 新增行 / 上下文行的新行号；删除行为空 */
  newNo: number | null
  /** gap 行省略了多少行 */
  skipped?: number
  /**
   * 「这一段 hunk 的第一行改动」——只有全量模式给 true。
   *
   * 用来在左缘打一个「AI 改」小标（对齐 agent 里 DiffView 的 ai-hunk 标记）：
   * 一个 hunk 里可能同时有删和增，标在第一个改动行上，用户一眼知道从哪行开始变。
   */
  marked?: boolean
}

export type CodeDiffStats = {
  added: number
  removed: number
  /** 真的一行都没变（只统计增删：只挪了缩进也算变，缩进也是增删） */
  changed: boolean
  /** 未改动的行数（全量模式算「内容没动」那几行，折叠模式用不上） */
  context?: number
}

/** 按行切；末尾那个空串是换行符造成的伪行，不能算一行代码 */
function splitLines(value: string): string[] {
  const lines = value.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function countCodeDiff(before: string, after: string): CodeDiffStats {
  if (before === after) return { added: 0, removed: 0, changed: false }
  let added = 0
  let removed = 0
  for (const part of diffLines(before, after, { ignoreNewlineAtEof: true })) {
    if (part.added) added += part.count ?? splitLines(part.value).length
    else if (part.removed) removed += part.count ?? splitLines(part.value).length
  }
  return { added, removed, changed: added > 0 || removed > 0 }
}

/** 一条「展开到行」的中间结构：编号在拼 hunk 头时还要用 */
type FlatRow = {
  kind: 'add' | 'remove' | 'context'
  text: string
  oldNo: number | null
  newNo: number | null
}

/** 先把两段代码摊平成带行号的整行列表（不改动的内容也全留着） */
function flattenDiff(before: string, after: string): FlatRow[] {
  const rows: FlatRow[] = []
  let oldNo = 1
  let newNo = 1

  for (const part of diffLines(before, after, { ignoreNewlineAtEof: true })) {
    for (const line of splitLines(part.value)) {
      if (part.added) {
        rows.push({ kind: 'add', text: line, oldNo: null, newNo: newNo++ })
        continue
      }
      if (part.removed) {
        rows.push({ kind: 'remove', text: line, oldNo: oldNo++, newNo: null })
        continue
      }
      rows.push({ kind: 'context', text: line, oldNo: oldNo++, newNo: newNo++ })
    }
  }

  return rows
}

/**
 * 折叠读法：未改动的行只保留首尾各 `context` 行，中间折成一条 gap。
 *
 * AI 改一段 200 行的初始化代码时，把整段原文都摊在气泡里，用户要滚很久
 * 才能看到真正改的那两行。
 */
export function buildCodeDiffRows(before: string, after: string, context = 2): CodeDiffRow[] {
  const rows: CodeDiffRow[] = []
  let oldNo = 1
  let newNo = 1
  let key = 0

  for (const part of diffLines(before, after, { ignoreNewlineAtEof: true })) {
    const lines = splitLines(part.value)

    if (part.added) {
      for (const line of lines) {
        rows.push({ key: key++, kind: 'add', text: line, oldNo: null, newNo: newNo++ })
      }
      continue
    }

    if (part.removed) {
      for (const line of lines) {
        rows.push({ key: key++, kind: 'remove', text: line, oldNo: oldNo++, newNo: null })
      }
      continue
    }

    const total = lines.length
    const skipped = total - context * 2
    if (skipped <= 0) {
      for (const line of lines) {
        rows.push({ key: key++, kind: 'context', text: line, oldNo: oldNo++, newNo: newNo++ })
      }
      continue
    }

    for (let index = 0; index < context; index += 1) {
      rows.push({ key: key++, kind: 'context', text: lines[index], oldNo: oldNo++, newNo: newNo++ })
    }
    rows.push({ key: key++, kind: 'gap', text: '', oldNo: null, newNo: null, skipped })
    oldNo += skipped
    newNo += skipped
    for (let index = total - context; index < total; index += 1) {
      rows.push({ key: key++, kind: 'context', text: lines[index], oldNo: oldNo++, newNo: newNo++ })
    }
  }

  return rows
}

/**
 * 全量读法：按 `@@ -a,b +c,d @@` 分 hunk，每段前后留 `context` 行，
 * 中间的长段不折叠（hunk 之间本来就已经隔离了）。
 *
 * 与折叠版的区别不只是「多显示几行」：有了 hunk 头，用户能把这里看到的
 * 行号直接对到左边 Monaco 的行号上（"改的是第 18 行"），折叠版做不到。
 */
export function buildHunkCodeDiffRows(before: string, after: string, context = 3): CodeDiffRow[] {
  const flat = flattenDiff(before, after)
  const changeIndexes: number[] = []
  flat.forEach((row, index) => {
    if (row.kind !== 'context') changeIndexes.push(index)
  })
  if (!changeIndexes.length) return []

  /* 两处改动之间的未改动行 ≤ 2*context 就并成同一个 hunk（unified diff 的老规矩） */
  const groups: Array<{ start: number; end: number }> = []
  let start = changeIndexes[0]
  let end = changeIndexes[0]
  for (const index of changeIndexes.slice(1)) {
    if (index - end - 1 <= context * 2) {
      end = index
      continue
    }
    groups.push({ start, end })
    start = index
    end = index
  }
  groups.push({ start, end })

  const rows: CodeDiffRow[] = []
  let key = 0

  for (const group of groups) {
    const from = Math.max(0, group.start - context)
    const to = Math.min(flat.length, group.end + context + 1)
    const slice = flat.slice(from, to)

    const oldStart = slice.find((row) => row.oldNo != null)?.oldNo ?? 0
    const newStart = slice.find((row) => row.newNo != null)?.newNo ?? 0
    const oldCount = slice.filter((row) => row.oldNo != null).length
    const newCount = slice.filter((row) => row.newNo != null).length

    rows.push({
      key: key++,
      kind: 'hunk',
      text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldNo: null,
      newNo: null,
    })

    let marked = false
    for (const row of slice) {
      const isChange = row.kind !== 'context'
      rows.push({
        key: key++,
        kind: row.kind,
        text: row.text,
        oldNo: row.oldNo,
        newNo: row.newNo,
        marked: isChange && !marked ? ((marked = true), true) : false,
      })
    }
  }

  return rows
}

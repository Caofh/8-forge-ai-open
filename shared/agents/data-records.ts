/**
 * 「重要数据」模块的数据结构。
 *
 * 用于存放需要长期保留、且可能被模型引用的关键信息：
 * 服务器 IP、账号密码、常用配置、重要代码片段等。
 *
 * 一条记录只有两种形态：
 *  - `json`：结构化的 JSON 数据（编辑器按 json 高亮，保存前做格式校验）
 *  - `code`：任意语言的代码片段（`language` 记录 Monaco 的语言 id）
 *
 * 存放位置：`agents/sql-DB/data-records.sqlite` 的 `agent_data_records` 表（与其它数据库放在一起，
 * 随「备份全部数据」一起打包）。旧版本的单文件 `agents/data-records.json` 会在首次启动时自动迁入。
 */
export type DataRecordKind = 'json' | 'code'

export interface DataRecord {
  id: string
  /** 显示名称，模型按名字取用时也用它匹配 */
  name: string
  kind: DataRecordKind
  /** 仅 code 类型有意义，取 Monaco 的 language id（typescript / python / shell …） */
  language: string
  /** 说明这条数据是什么、怎么用；为空时模型只能靠名字判断 */
  description: string
  content: string
  createdAt: string
  updatedAt: string
}

export interface DataRecordDraft {
  name: string
  kind: DataRecordKind
  language: string
  description: string
  content: string
}

/** 代码片段可选语言（Monaco language id + 展示名） */
export const DATA_RECORD_CODE_LANGUAGES: { id: string; label: string }[] = [
  { id: 'typescript', label: 'TypeScript' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'json', label: 'JSON' },
  { id: 'html', label: 'HTML' },
  { id: 'css', label: 'CSS' },
  { id: 'python', label: 'Python' },
  { id: 'java', label: 'Java' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'cpp', label: 'C++' },
  { id: 'csharp', label: 'C#' },
  { id: 'php', label: 'PHP' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'shell', label: 'Shell' },
  { id: 'sql', label: 'SQL' },
  { id: 'yaml', label: 'YAML' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'plaintext', label: '纯文本' },
]

export const DEFAULT_DATA_RECORD_LANGUAGE = 'plaintext'

/**
 * 校验 JSON 文本。
 * 返回 null 表示合法，否则返回可直接展示的错误说明。
 */
export function validateDataRecordJson(json: string): string | null {
  const text = json.trim()
  if (!text) return '内容不能为空'
  try {
    JSON.parse(text)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

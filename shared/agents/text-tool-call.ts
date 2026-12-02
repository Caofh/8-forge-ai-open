/** Models sometimes emit tool calls as plain text instead of native tool_calls. */

import { OPENAI_AGENT_TOOLS } from './tools'

export type ParsedTextToolCall = {
  name: string
  args: string
}

const TEXT_TOOL_CALL_PATTERN =
  /\[Tool call:\s*([a-zA-Z_][\w-]*)\(\s*(\{[\s\S]*?\})\s*\)\s*\]/gi

/**
 * 允许从正文里识别出来的工具名。
 *
 * ── 为什么要从工具定义里派生，而不是手写一份（2026-10-23）────────────────
 * 这里原来是手写的十几个名字（run_command / open_terminal / sidebar_* / web_search…），
 * 于是 `read_file`、`write_file`、`mcp_call_tool`、`update_project_memory` 这些
 * 「模型偶尔也会写成文本」的调用会被直接丢掉 —— 收不到工具结果的模型只能对用户
 * 说一句「我没有这个能力」。改成从 `OPENAI_AGENT_TOOLS` 派生之后，工具集加一个，
 * 这里自动跟上，不存在第二份清单。
 *
 * `baidu_search` 保留为别名：旧会话 / 旧提示词里出现过这个名字，不能让它变成未知工具。
 */
const KNOWN_TOOL_NAMES = new Set<string>([
  ...OPENAI_AGENT_TOOLS.map((tool) => tool.function.name),
  'baidu_search',
])

function isKnownToolName(name: string) {
  return KNOWN_TOOL_NAMES.has(name)
}

function normalizeArgs(raw: string) {
  try {
    JSON.parse(raw)
    return raw
  } catch {
    return '{}'
  }
}

/** Extract `[Tool call: name({...})]` blocks from model text output. */
export function parseTextToolCalls(text: string): ParsedTextToolCall[] {
  if (!text.trim()) return []

  const results: ParsedTextToolCall[] = []
  const seen = new Set<string>()

  for (const match of text.matchAll(TEXT_TOOL_CALL_PATTERN)) {
    const name = match[1]
    const args = normalizeArgs(match[2])
    if (!isKnownToolName(name)) continue

    const key = `${name}:${args}`
    if (seen.has(key)) continue
    seen.add(key)
    results.push({ name, args })
  }

  return results
}

/** Remove parsed text tool call markers so they are not shown to the user. */
export function stripTextToolCalls(text: string) {
  return text
    .replace(TEXT_TOOL_CALL_PATTERN, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

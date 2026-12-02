/**
 * CLI 内置工具兜底路由
 *
 * 背景：CLI 模式（codex-cli / claude code-cli）使用的是系统级 AI Agent，
 * 它们本身不具备 8-forge-ai 的「内置工具」能力（右侧浏览器、右侧终端、
 * 子会话、文件解析、联网搜索等）。为保持与内置 Agent 一致的工具体验，
 * 当用户在 CLI 底部输入框里输入「显式内置工具指令」时，由本路由拦截，
 * 直接调用当前项目的内置工具兜底，而不是把原文写入 CLI 终端。
 *
 * 设计原则：
 * - detectCliToolIntent 为纯函数，便于单测与后续扩展。
 * - 只识别「命令式」的显式指令，避免误拦截普通自然语言输入。
 * - 未命中时返回 handled=false，输入照常进入 CLI 终端。
 */

export type CliToolIntentKind =
  | 'open-browser'
  | 'web-search'
  | 'open-terminal'
  | 'open-subconversation'
  | 'open-file-parser'
  | 'open-external'

export interface CliToolIntent {
  kind: CliToolIntentKind
  /** 指令参数（如 URL / 搜索词 / 终端命令 / 子会话提示词 / 文件路径） */
  value: string
  /** 可选标题 */
  title?: string
}

export interface CliBuiltinToolHandlers {
  /** 打开/复用右侧浏览器，并加载 URL（或搜索词）。url 为空时仅打开一个浏览器标签页。 */
  openBrowser: (url: string, title?: string) => void
  /** 联网搜索：在右侧浏览器打开搜索结果页。 */
  webSearch: (query: string) => void
  /** 打开右侧终端；可选向终端写入并执行一条命令。 */
  openTerminal: (command?: string) => void
  /** 打开右侧子会话，并将提示词注入后发送。 */
  openSubconversation: (prompt: string) => void
  /** 打开右侧文件解析 / 代码编辑器。 */
  openFileParser: (path: string) => void
  /** 使用系统默认浏览器打开外部链接。 */
  openExternal: (url: string) => void
}

/**
 * 识别输入是否为显式内置工具指令。
 * 返回 null 表示不是内置工具指令，应原样交给 CLI 终端。
 */
export function detectCliToolIntent(input: string): CliToolIntent | null {
  const raw = (input ?? '').trim()
  if (!raw) return null

  // 联网搜索：web_search / web搜索 / 联网搜索 / 帮我搜索 / 查一下 / 搜索 <query>
  const webSearch = raw.match(
    /^(?:web_?search|web搜索|联网搜索|帮我搜索|查一下|搜索)[:：\s]+(.+)/i,
  )
  if (webSearch && webSearch[1]?.trim()) {
    return { kind: 'web-search', value: webSearch[1].trim() }
  }

  // @browser <url|搜索词>
  const atBrowser = raw.match(/^@browser\s+(.+)/i)
  if (atBrowser && atBrowser[1]?.trim()) {
    return { kind: 'open-browser', value: atBrowser[1].trim() }
  }

  // 打开[右侧]浏览器[访问|打开][:]? <url>
  const browserOpen = raw.match(
    /^打开(?:右侧)?(?:浏览器|网页)[\s:：]*访问?[\s:：]*(.+)$/i,
  )
  if (browserOpen && browserOpen[1]?.trim()) {
    return { kind: 'open-browser', value: browserOpen[1].trim(), title: 'AI 浏览器' }
  }

  // 打开[链接|网址|外部链接] <url>
  const linkOpen = raw.match(/^打开(?:链接|网址|外部链接)[\s:：]+(.+)/i)
  if (linkOpen && linkOpen[1]?.trim()) {
    return { kind: 'open-external', value: linkOpen[1].trim() }
  }

  // 打开[右侧]浏览器（不带 URL，仅打开浏览器标签页）
  if (/^打开(?:右侧)?浏览器[\s:：]*$/i.test(raw)) {
    return { kind: 'open-browser', value: '', title: 'AI 浏览器' }
  }

  // @terminal [command]
  const atTerminal = raw.match(/^@terminal\s*(.*)/i)
  if (atTerminal) {
    return { kind: 'open-terminal', value: (atTerminal[1] ?? '').trim() }
  }

  // 打开[右侧]终端[ command]
  const termOpen = raw.match(/^打开(?:右侧)?终端[\s:：]*([\s\S]*)$/i)
  if (termOpen) {
    return { kind: 'open-terminal', value: termOpen[1].trim() }
  }

  // @sub <prompt>
  const atSub = raw.match(/^@sub\s+(.+)/i)
  if (atSub && atSub[1]?.trim()) {
    return { kind: 'open-subconversation', value: atSub[1].trim() }
  }

  // @file <path>
  const atFile = raw.match(/^@file\s+(.+)/i)
  if (atFile && atFile[1]?.trim()) {
    return { kind: 'open-file-parser', value: atFile[1].trim() }
  }

  return null
}

/**
 * 触发内置工具兜底：识别命中后调用对应 handler。
 * 未命中返回 { handled: false }，调用方应照常把输入交给 CLI 终端。
 */
export function routeCliToolIntent(
  input: string,
  handlers: CliBuiltinToolHandlers,
): { handled: boolean; intent?: CliToolIntent } {
  const intent = detectCliToolIntent(input)
  if (!intent) return { handled: false }

  switch (intent.kind) {
    case 'open-browser':
      handlers.openBrowser(intent.value, intent.title)
      break
    case 'web-search':
      handlers.webSearch(intent.value)
      break
    case 'open-terminal':
      handlers.openTerminal(intent.value)
      break
    case 'open-subconversation':
      handlers.openSubconversation(intent.value)
      break
    case 'open-file-parser':
      handlers.openFileParser(intent.value)
      break
    case 'open-external':
      handlers.openExternal(intent.value)
      break
  }

  return { handled: true, intent }
}

/** 供 UI 了解当前支持的指令前缀，便于展示到提示文本中。 */
export const CLI_TOOL_INTENT_HINT = [
  '@browser <url|搜索词>',
  '@terminal [命令]',
  '@sub 侧边栏打开子会话',
  '@file 侧边栏打开代码编辑器',
  '打开右侧浏览器访问：<url>',
  '打开右侧终端 [命令]',
  '搜索 <关键词>',
  '联网搜索 <关键词>',
].join('\n')

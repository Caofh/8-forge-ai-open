import type { ChatMessage, MessageAttachment, SlashChipMeta, ToolRun } from '../../shared/agents/types'

/** session.json 中 tool 输出上限（events.jsonl 仍保留完整运行时记录） */
export const SESSION_TOOL_OUTPUT_MAX = 8192
const SESSION_TEXT_MAX = 64_000
/** 会话引用快照的落库上限：它的预算由 shared/documents/session-reference.ts 决定（200k） */
const SESSION_SLASH_SESSION_MAX = 200_000
const SESSION_FILE_PATCH_MAX = 16_384
/** 单条追问建议的长度上限：一句话的按钮，超出即视为模型跑偏，截断而不是整条丢弃。 */
const SESSION_FOLLOW_UP_MAX = 200
/** 追问建议条数上限：UI 一列最多摆 3 条，多出的不落盘。 */
const SESSION_FOLLOW_UP_COUNT_MAX = 3

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[+${text.length - max} chars truncated]`
}

function redactSecrets(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/"apiKey"\s*:\s*"[^"]+"/g, '"apiKey":"***"')
}

function compactToolRun(run: ToolRun): ToolRun {
  return {
    name: run.name,
    input: run.input,
    output: truncateText(redactSecrets(run.output), SESSION_TOOL_OUTPUT_MAX),
  }
}

function compactAttachment(att: MessageAttachment): MessageAttachment {
  // 图片必须保留 base64，否则切换 session 后无法渲染
  if (att.kind === 'image') {
    return att
  }
  return {
    ...att,
    textContent: att.textContent
      ? truncateText(att.textContent, SESSION_TEXT_MAX)
      : undefined,
    filePath: att.filePath,
    rootPath: att.rootPath,
  }
}

function compactSlashChip(chip: SlashChipMeta): SlashChipMeta {
  // 引入的文档正文 / 工作流摘要 / 会话记录要跟着消息进历史：下一轮对话仍需要它
  // （模型没有工具回查），所以这里保留 content，只按上限截断，避免一条消息把整列撑爆。
  //
  // 会话快照的上限放宽：它本身已经按 200k 总预算「保头 + 保尾」裁过，
  // 若这里再按 64k 前缀截断，砍掉的恰好是用户要引用的最新那条回答。
  //
  // storage 必须原样保留：文档正文存在 SQLite 里、模型没有读它的工具，
  // 这段「库在哪 + 怎么查」是正文之外唯一能让模型自行回查的信息，几行字，不需要压缩。
  if (!chip.content) return chip
  const max = chip.kind === 'session' ? SESSION_SLASH_SESSION_MAX : SESSION_TEXT_MAX
  return { ...chip, content: truncateText(chip.content, max) }
}

function compactMessage(msg: ChatMessage): ChatMessage {
  const out: ChatMessage = {
    id: msg.id,
    role: msg.role,
    content: truncateText(msg.content, SESSION_TEXT_MAX),
    createdAt: msg.createdAt,
  }
  if (msg.reasoning) {
    out.reasoning = truncateText(msg.reasoning, SESSION_TEXT_MAX)
  }
  if (msg.slashChips?.length) {
    out.slashChips = msg.slashChips.map(compactSlashChip)
  }
  if (msg.attachments?.length) {
    out.attachments = msg.attachments.map(compactAttachment)
  }
  if (msg.toolRuns?.length) {
    out.toolRuns = msg.toolRuns.map(compactToolRun)
  }
  if (msg.fileChanges?.length) {
    out.fileChanges = msg.fileChanges.map((change) => ({
      filePath: change.filePath,
      patch: truncateText(change.patch, SESSION_FILE_PATCH_MAX),
    }))
  }
  if (msg.tokenUsage) {
    out.tokenUsage = msg.tokenUsage
  }
  // 回合耗时与模型调用轮数：占用极小，但决定了消息底部能否展示「耗时 / 轮数」，
  // 因此必须落盘，且不能被压缩逻辑丢掉。
  if (typeof msg.durationMs === 'number') {
    out.durationMs = msg.durationMs
  }
  if (typeof msg.modelRounds === 'number') {
    out.modelRounds = msg.modelRounds
  }
  /*
   * 追问建议：几条短句，体积可忽略，但决定了消息底部那排按钮在刷新 / 切换会话后
   * 是否还在 —— 丢了就等于用户下次打开会话时这条回答「少了一半」。
   * 逐条截断到一句话的长度，防止模型偶发吐出一大段正文占满 messages_json。
   */
  if (msg.followUps?.length) {
    out.followUps = msg.followUps
      // 这里刻意不用 truncateText：它会给长文本追加一行「已截断」说明，
      // 而追问建议是要原样发出去的**用户话语**，多出来的说明会污染这条消息。
      .map((item) => item.trim().slice(0, SESSION_FOLLOW_UP_MAX))
      .filter(Boolean)
      .slice(0, SESSION_FOLLOW_UP_COUNT_MAX)
  }
  /*
   * 本轮干预留痕（补充提示词 / 立即结束）。
   *
   * 与耗时同理：体积很小（几条短文本 + 一个布尔），但决定了消息上能否打出
   * 「被补充过 / 被要求收尾」的 tag，以及能否展开看每次补充了什么 ——
   * 丢了就等于用户白补充了。补充正文按消息正文同一上限截断，避免一条超长补充撑爆消息。
   */
  if (msg.turnIntervention) {
    const { supplements, finishNow, finishedAt } = msg.turnIntervention
    out.turnIntervention = {
      supplements: supplements.map((item) => ({
        /*
         * 同样走脱敏：用户在「补充提示词」里贴一段配置或日志是常见用法，
         * 其中很可能带着密钥；这条文本会原样落进 messages_json。
         */
        text: truncateText(redactSecrets(item.text), SESSION_TEXT_MAX),
        imageCount: item.imageCount,
        createdAt: item.createdAt,
      })),
      finishNow,
      finishedAt,
    }
  }
  return out
}

/** 落盘前压缩消息：截断 tool 输出、脱敏、去掉冗余空白字段 */
export function compactSessionMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(compactMessage)
}

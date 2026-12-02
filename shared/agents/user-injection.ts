/**
 * 用户在一次**模型循环进行中**追加内容时，投递给模型的文本。
 *
 * 两种追加走的是同一条路：不 abort、不打断循环，只在「下一次模型调用」的
 * messages 末尾多出一条 user 消息。因此两条消息都必须写成「指令语气」，
 * 并且明确它是本轮进行中的追加，而不是一次新的提问 —— 否则模型会把它当成
 * 用户换了话题，从头再讲一遍。
 *
 * ── 为什么不做成 abort / 新回合 ────────────────────────────────────────────
 * 中断（abort-message）会让整轮工作作废：已跑过的工具结果全部丢失，用户回来还得
 * 重新描述一遍需求。这里的两个动作都要「保住已经做完的部分」：
 *  - 补充提示词：模型带着新要求继续做同一件事；
 *  - 立即结束：模型不再开新的工具调用，直接收口给出结论。
 *
 * ── 为什么两段都指向「用用户的语言」──────────────────────────────────────
 * system prompt 与这几条注入都是英文，但用户几乎总是中文提问。不写这一句，
 * 每次补充提示词之后模型的语气与语种就可能跳一次。
 */

import type { AnthropicContentPart, OpenAIContentPart } from './attachments'
import type { MessageAttachment } from './types'

/** 「立即结束」时追加给模型的指令：停止循环，直接给出收尾结论。 */
export const USER_FINISH_NOW_MESSAGE =
  'The user asked to finish this turn right now. Do not call any more tools and do not continue '
  + 'the previous plan or start new work. Return the final answer immediately: summarize what has '
  + 'already been completed, what is still unfinished, and what the next step would be. '
  + 'Answer in the same language the user has been using.'

/**
 * 一次「往本轮循环里塞东西」的完整投递内容。
 *
 * 主进程按会话维护这个信箱，模型循环每发起一次请求前取走一次（取走即清空），
 * 因此两次操作即使落在同一轮请求里也不会互相覆盖：
 * 用户先补充一句、再点立即结束，下一次模型调用同时拿到「补充」与「收口」两条指令。
 */
export interface AgentTurnInjection {
  /** 用户补充的提示词，按追加顺序排列。 */
  supplements: TurnSupplement[]
  /** 用户点了「立即结束」：本轮下一次调用不再给工具，直接收尾给结论。 */
  finishNow: boolean
}

/**
 * 一条「补充提示词」。
 *
 * 为什么是对象而不是纯字符串：用户可以在补充输入框里直接粘贴截图（「这个按钮的位置不对，
 * 照这张图改」）。截图必须与那句话一起送进**同一条** user 消息 —— 拆成两条会让模型
 * 先看到一张图、再看到一句指代不明的话，反而更糊涂。
 */
export interface TurnSupplement {
  /** 文字部分；只贴了截图没写字时为空串。 */
  text: string
  /** 随这条补充一起下发的截图（仅 image 类附件）。 */
  images?: MessageAttachment[]
}

/** 「补充提示词 / 立即结束」两个动作的回执。 */
export interface AgentTurnInjectionAck {
  /**
   * 投递时这一轮是否真的还在跑。
   *
   * 为 false 表示回合已经结束（或压根没开始）：内容仍被丢弃，界面据此提示
   * 「本轮已结束」，而不是让用户以为补充已经生效。
   */
  queued: boolean
}

/** 补充消息的固定指令段：说明「这是本轮进行中的追加」，而不是一次新提问。 */
const USER_SUPPLEMENT_PREAMBLE = [
  '---',
  '[User supplement] The user added the following while you were working on this turn, '
    + 'not as a new question. Follow it for the rest of this turn; it takes precedence over '
    + 'your current plan where they conflict, and you do not need to restart finished work. '
    + 'Answer in the same language the user has been using.',
].join('\n')

/** 只贴了截图、一个字都没写时，模型仍要知道这些图是「用户此刻要我照做的样子」。 */
const USER_SUPPLEMENT_IMAGE_NOTE =
  '[Attached screenshot] The user attached these screenshots as part of this supplement. '
  + 'Treat them as what the user is pointing at right now — the problem to fix or the result to match.'

/** 把多条补充的文字拼成一段；只贴图没写字时返回空串（此时用截图说明段兜底）。 */
function supplementBody(notes: readonly TurnSupplement[] | readonly string[]) {
  return notes
    .map((note) => (typeof note === 'string' ? note : note.text))
    .map((note) => note.trim())
    .filter(Boolean)
    .join('\n\n')
}

function supplementImageCount(notes: readonly TurnSupplement[] | readonly string[]) {
  return notes.reduce(
    (total, note) => total + (typeof note === 'string' ? 0 : note.images?.length ?? 0),
    0,
  )
}

/**
 * 一条 user 消息里可以装多条补充（用户连点两次也能一次带走）。
 *
 * 这是**纯文本**版本：不含截图时仍然产出字符串，与改造前完全一致，
 * 请求体形状不变（不会把一条纯文本请求升格成多模态）。
 */
export function buildUserSupplementMessage(notes: readonly TurnSupplement[] | readonly string[]): string {
  const body = supplementBody(notes)
  if (body) return `${USER_SUPPLEMENT_PREAMBLE}\n\n${body}`
  // 只贴图没写字：给一句「图就是要求」，否则这条消息对模型来说只有几张图、没有任何指令。
  return supplementImageCount(notes) ? `${USER_SUPPLEMENT_PREAMBLE}\n\n${USER_SUPPLEMENT_IMAGE_NOTE}` : USER_SUPPLEMENT_PREAMBLE
}

/**
 * 多模态版本：补充里带截图时，把文字与图片拼成一条 user 消息的 content 数组
 * （OpenAI 的 `text` / `image_url` 分块，或 Anthropic 的 `text` / `image` 分块）。
 *
 * 为什么单独抽一个函数、而不是让调用方各自拼：
 * 两个协议的块形状不同，但**块顺序必须一致** —— 先指令段、再用户原话、最后图片。
 * 顺序反了（图片在前）时，模型容易把图片当成「上一轮遗留的上下文」而不是本条要求。
 *
 * 没有图片时返回字符串、绝不返回单元素数组：字符串形状的请求体与改造前逐字节相同，
 * 不给网关留任何新的 400 机会。
 */
export function buildUserSupplementContent<T extends OpenAIContentPart | AnthropicContentPart>(
  notes: readonly TurnSupplement[],
  buildImagePart: (image: MessageAttachment) => T,
): string | (T | { type: 'text'; text: string })[] {
  const text = buildUserSupplementMessage(notes)
  const images = notes.flatMap((note) => note.images ?? [])
  if (!images.length) return text

  const parts: (T | { type: 'text'; text: string })[] = [{ type: 'text', text }]
  for (const image of images) parts.push(buildImagePart(image))
  return parts
}

/**
 * 本轮「投递箱」：把用户在模型循环进行中追加的内容暂存起来，
 * 由模型循环在下一次发起请求前取走（见 `AgentRuntimeHooks.takeUserInjection`）。
 *
 * ── 为什么需要一个独立模块 ────────────────────────────────────────────────
 * 投递方是 IPC handler（service），取走方是模型循环（openai-agent / anthropic-agent，
 * 由 turn-runner 装配 hooks）。service 已经 import 了 turn-runner，反过来 import
 * 会成环，所以这份状态放在两边都能引用的独立文件里。
 *
 * ── 生命周期 ──────────────────────────────────────────────────────────────
 * 键是会话 id（也就是回合的 threadId）：主会话、各子会话各有一格，互不串味。
 * 回合结束时必须 clear（由 turn-runner 的 finally 负责）—— 否则一个在回合末尾
 * 才投递进来的补充会留到下一轮，变成「用户没说的话」被喂给模型。
 */
import type { AgentTurnInjection, TurnSupplement } from '../../shared/agents/user-injection'
import { isPersistedImageAttachment } from '../../shared/agents/attachments'
import type { MessageAttachment, TurnInterventionRecord } from '../../shared/agents/types'

interface InjectionMailbox {
  supplements: TurnSupplement[]
  finishNow: boolean
}

const mailboxes = new Map<string, InjectionMailbox>()

/**
 * 「本轮被用户干预过」的留痕账本（threadId → 记录）。
 *
 * ── 为什么必须与信箱分开存 ────────────────────────────────────────────────
 * 信箱是**消费型**的：每次模型调用取走即清空（见 takeTurnInjection）。
 * 而留痕要活到回合结束 —— 用户补充了三次提示词，最终只应该在那条助手消息上
 * 看到三条记录，不能因为「第三次补充在最后一个模型调用里被消费」就只剩一条。
 *
 * ── 记的是什么 ────────────────────────────────────────────────────────────
 * 只记「用户确实做了这个动作」，不记投放成功与否：内容已经进了信箱就算数
 * （模型一定会在下一次调用读到它，或者整轮失败时被放回）。回合结束后由
 * turn-runner 取走、挂到这一轮的助手消息上（见 ChatMessage.turnIntervention）。
 */
const interventions = new Map<string, TurnInterventionRecord>()

function interventionOf(threadId: string): TurnInterventionRecord {
  const existing = interventions.get(threadId)
  if (existing) return existing
  const created: TurnInterventionRecord = { supplements: [], finishNow: false, finishedAt: '' }
  interventions.set(threadId, created)
  return created
}

function mailboxOf(threadId: string): InjectionMailbox {
  const existing = mailboxes.get(threadId)
  if (existing) return existing
  const created: InjectionMailbox = { supplements: [], finishNow: false }
  mailboxes.set(threadId, created)
  return created
}

/**
 * 只保留下发得出去的截图。
 *
 * 历史消息里被压缩成占位符的图片（`data` 以 `[base64` 开头）没有可发送的字节，
 * 带上去只会让网关 400；这里提前剔掉，剩下的内容照常投递。
 */
function sendableImages(images?: MessageAttachment[]): MessageAttachment[] | undefined {
  if (!images?.length) return undefined
  const usable = images.filter(
    (image) => image.kind === 'image' && isPersistedImageAttachment(image),
  )
  return usable.length ? usable : undefined
}

/** 追加一条补充提示词（可带截图，也可只带截图不写字）。 */
export function queueUserSupplement(
  threadId: string,
  text: string,
  images?: MessageAttachment[],
): void {
  const trimmed = text.trim()
  const usable = sendableImages(images)
  // 文字与截图都为空：没有任何可投递的内容，不能进信箱（否则会多出一条空指令）。
  if (!trimmed && !usable) return
  mailboxOf(threadId).supplements.push({
    text: trimmed,
    ...(usable ? { images: usable } : {}),
  })
  /*
   * 留痕：只在「内容真的进了信箱」之后记，所以在聊天面板里敲空回车不会留下记录。
   * 截图只记张数 —— 图片本身就在这一轮 user 消息的上下文里，不必再往消息对象里存一份。
   */
  interventionOf(threadId).supplements.push({
    text: trimmed,
    imageCount: usable?.length ?? 0,
    createdAt: new Date().toISOString(),
  })
}

/** 标记「本轮立即结束」。 */
export function queueFinishNow(threadId: string): void {
  mailboxOf(threadId).finishNow = true
  const record = interventionOf(threadId)
  record.finishNow = true
  record.finishedAt = new Date().toISOString()
}

/**
 * 取走本轮的干预留痕（回合结束时调用一次，取走即清空）。
 *
 * 没有任何干预时返回 undefined —— 让「自然跑完的回合」在消息上完全不留字段，
 * 也不给已有的历史消息引入空对象噪声。
 */
export function takeTurnIntervention(threadId: string): TurnInterventionRecord | undefined {
  const record = interventions.get(threadId)
  if (!record) return undefined
  interventions.delete(threadId)
  if (!record.supplements.length && !record.finishNow) return undefined
  return {
    supplements: record.supplements,
    finishNow: record.finishNow,
    finishedAt: record.finishedAt,
  }
}

/** 清空留痕（回合被中止 / 最终失败时也要清，跨回合不残留）。 */
export function clearTurnIntervention(threadId: string): void {
  interventions.delete(threadId)
}

/**
 * 取走并清空。
 *
 * 「取走即清空」让语义变成「每次模型调用最多消费一次」：用户连点两次补充，
 * 第二次自然落到下一个模型调用上，不会在同一轮里被重复注入两遍。
 */
export function takeTurnInjection(threadId: string): AgentTurnInjection | undefined {
  const mailbox = mailboxes.get(threadId)
  if (!mailbox) return undefined
  if (!mailbox.supplements.length && !mailbox.finishNow) {
    mailboxes.delete(threadId)
    return undefined
  }
  const injection: AgentTurnInjection = {
    supplements: mailbox.supplements,
    finishNow: mailbox.finishNow,
  }
  mailboxes.delete(threadId)
  return injection
}

/** 回合结束（成功 / 失败 / 中止）时清空，跨回合不残留。 */
export function clearTurnInjection(threadId: string): void {
  mailboxes.delete(threadId)
}

/**
 * 只看一眼「本轮是否已被要求立即结束」，不取走内容。
 *
 * 用在工具结果回来之后、真正执行这批工具之前：用户在这一轮里点了「立即结束」，
 * 再把这批工具跑下去就等于「继续循环」——与他的意图相反。此时不消费信箱
 * （直接收口、回合随结束清空），只按这个判断改走收口请求。
 */
export function peekFinishNow(threadId: string): boolean {
  return mailboxes.get(threadId)?.finishNow === true
}

/**
 * 把刚被取走的内容放回去。
 *
 * 场景：内容已经取走、却发现这次模型请求失败（网络错误 / 非 2xx / 流中断）——
 * 整轮会由 `runAgentTurnWithTimeoutRetry` 重试，而重试是从原始 messages 重新构建
 * 请求的，刚才追加的那条 user 消息自然也没了。若不还回来，用户会看到「补充已加入本轮」
 * 却什么都没发生。放回队首保证下一次尝试仍按原顺序注入。
 */
export function restoreTurnInjection(threadId: string, injection: AgentTurnInjection): void {
  const mailbox = mailboxOf(threadId)
  if (injection.supplements.length) {
    mailbox.supplements = [...injection.supplements, ...mailbox.supplements]
  }
  if (injection.finishNow) mailbox.finishNow = true
}

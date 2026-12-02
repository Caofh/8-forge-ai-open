/**
 * 「工作流分享」的共享契约：秘钥规则 + 两端（主进程 / 渲染层）都要用的数据结构。
 *
 * 秘钥由**服务端生成**（见 服务端 `8ForgeAi/workflowShare` 控制器），
 * 客户端这一侧只做三件事：
 *  1. 展示时按四位一组加分隔符（秘钥是要用户手动转发 / 手抄的，连成 16 位很难读）；
 *  2. 接收时把用户粘贴进来的内容归一化（去掉横线 / 空格、转大写）；
 *  3. 归一化后长度不为 16 时**本地先拦一次**，不白跑一趟网络。
 *
 * 归一化必须与**服务端同一套规则**（服务端也会做一次同样的归一化）。两边都做是有意的：
 * 服务端那一份保证「带横线的秘钥」在库里照样命中；客户端这一份让明显的错输入立刻有反馈。
 * 规则本身写在两处会漂，所以客户端与服务端都以本条注释里的一句话为准：
 * **仅保留 [0-9A-Z] 并转大写**。
 */

/** 秘钥长度（字符数），与服务端 SHARE_KEY_LENGTH 一致。 */
export const SHARE_KEY_LENGTH = 16

/**
 * 秘钥字符集，与服务端 SHARE_KEY_ALPHABET 一致。
 *
 * 去掉 0 / O / 1 / I / L 这些手抄容易混的字符 —— 秘钥的传递方式是「人转发给人」，
 * 抄错一位就取不到工作流。这里保留常量不是为了生成秘钥（生成在服务端），
 * 而是为了让「用户输入了字符集外的字符」能被明确识别成录入错误，而不是「秘钥不存在」。
 */
export const SHARE_KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** 归一化：仅保留 `[0-9A-Z]` 并转大写（与同名的服务端实现保持同一套规则）。 */
export function normalizeShareKey(raw: unknown): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
}

/** 用户粘贴 / 输入的内容是不是一把形状正确的秘钥（归一化后恰好 16 位）。 */
export function isValidShareKey(raw: unknown): boolean {
  return normalizeShareKey(raw).length === SHARE_KEY_LENGTH
}

/** 展示用格式：四位一组，`ABCD-EFGH-JKMN-PQRS`。 */
export function formatShareKey(raw: unknown): string {
  const key = normalizeShareKey(raw)
  if (key.length !== SHARE_KEY_LENGTH) return key
  return key.replace(/(.{4})(?=.)/g, '$1-')
}

/**
 * 秘钥字符集外字符的检查（用于给用户一句比「秘钥不存在」更有用的提示）。
 *
 * 归一化会把它们**静默丢掉** —— 这对「粘贴时带进了横线 / 空格」是对的，
 * 但对「用户把 J 抄成了 0」就不是：丢掉之后长度不足 16，报出来的是「秘钥格式不对」，
 * 用户并不知道自己错在哪。这个函数让界面能说清「秘钥里不该出现 0」。
 */
export function findInvalidShareKeyChars(raw: unknown): string[] {
  const text = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '')
  const invalid = new Set<string>()
  for (const char of text) {
    if (!/[0-9A-Z]/.test(char) || !SHARE_KEY_ALPHABET.includes(char)) invalid.add(char)
  }
  return [...invalid]
}

/** 某条本地工作流当前外发的那条线上记录（主进程记账，见 electron/workflow/online-share.ts）。 */
export interface WorkflowShareRecord {
  /** 本地工作流 id */
  workflowId: string
  /** 线上秘钥（接收方凭此取回工作流） */
  shareKey: string
  /** 推送时写入云端的标题（按服务端列宽收口后的值） */
  title: string
  /** ISO 串：上一次推送成功的时间 */
  updatedAt: string
}

/** 「分享给朋友」的结果：这一步同时完成了「推内容」与「拿秘钥」。 */
export interface WorkflowSharePublishResult {
  /** 服务端生成 / 已存在的秘钥（原样，未分组，客户端展示时自行 format） */
  shareKey: string
  /** true = 本次新建了线上记录；false = 更新了此前分享出去的那一条（秘钥不变） */
  created: boolean
  /** 云端实际保存的标题（按服务端 varchar(255) 收口后） */
  title: string
  updatedAt: string
}

/** 「接收来自朋友的分享」的结果。 */
export interface WorkflowShareReceiveResult {
  /** 落到本机的新工作流（id 已换成新的，不与分享方冲突） */
  workflowId: string
  /** 工作流名称 */
  name: string
  /** 云端那条记录的标题 */
  title: string
}

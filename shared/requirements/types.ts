/**
 * 「需求管理」模块的共享类型（主进程与渲染层共用）。
 *
 * 需求的定位：**开发过程中的任意独立需求**，跨项目存在。
 * 一个需求可以绑定多个 Ai-agent 会话（这些会话可以分属不同项目），
 * 因此需求本身不归属于任何项目 —— 项目信息一律来自被绑定的会话。
 */

/** 需求状态：待开始 / 进行中 / 已完成 */
export type RequirementStatus = 'todo' | 'doing' | 'done'

/** 需求优先级：低 / 普通 / 高 */
export type RequirementPriority = 'low' | 'normal' | 'high'

export const REQUIREMENT_STATUSES: RequirementStatus[] = ['todo', 'doing', 'done']
export const REQUIREMENT_PRIORITIES: RequirementPriority[] = ['low', 'normal', 'high']

export function normalizeRequirementStatus(value: unknown): RequirementStatus {
  return REQUIREMENT_STATUSES.includes(value as RequirementStatus) ? (value as RequirementStatus) : 'todo'
}

export function normalizeRequirementPriority(value: unknown): RequirementPriority {
  return REQUIREMENT_PRIORITIES.includes(value as RequirementPriority) ? (value as RequirementPriority) : 'normal'
}

/**
 * 需求绑定的一个会话。
 *
 * 库里只存 `sessionId` + `projectId`（绑定当时的值），其余字段在读取时按会话库
 * 实时补全 —— 会话会被改名、会话会被归档、也可能已经被删除。绑定记录不跟着失效，
 * 否则用户会看到「昨天绑的会话今天凭空消失了」，而不知道是自己归档/删除了它。
 */
export interface RequirementSessionLink {
  sessionId: string
  projectId: string
  /** 项目名（读取时按项目库实时解析，项目已删除时为空串） */
  projectName: string
  /** 会话标题（读取时按会话库实时解析，会话已删除时为空串） */
  title: string
  /** 会话最后更新时间（会话已删除时为空串） */
  updatedAt: string
  /** 会话消息条数（会话已删除时为 0） */
  messageCount: number
  /**
   * 会话是否已归档。
   *
   * 需求详情里**归档会话只展示、不可点击**：归档意味着用户主动把它移出了工作队列，
   * 从需求里点开一个「已经归档的会话」会把用户带到一个不在侧边栏列表里的页面，
   * 上下文全丢了。要恢复使用，得先去 Ai-agent 的历史里恢复归档。
   */
  archived: boolean
  /** 会话行是否仍然存在；false 表示绑定记录指向的会话已被删除 */
  exists: boolean
}

/**
 * 需求关联的一篇「文档-写作」文档。
 *
 * 与会话绑定同一套思路：库里只存 `documentId`（+ 绑定当时的 spaceId），
 * 标题 / 空间名 / 更新时间一律读取时按文档库实时补齐 —— 文档会被改名、会被移动空间、
 * 也会被删除。绑定记录不跟着失效，删掉了就显示「文档已不存在」，由用户自己解绑。
 */
export interface RequirementDocumentLink {
  documentId: string
  /** 文档所属空间（文档已删除时为绑定当时的值或空串） */
  spaceId: string
  /** 空间名（文档已删除时为空串） */
  spaceName: string
  /** 文档标题（文档已删除时为空串） */
  title: string
  /** 文档最后更新时间（文档已删除时为空串） */
  updatedAt: string
  /** 正文字符数（不含空白；文档已删除时为 0） */
  charCount: number
  /** 文档是否仍然存在；false 表示绑定记录指向的文档已被删除 */
  exists: boolean
}

/**
 * 需求的一条附件。
 *
 * 与「关联文档」不同：文档是**指向文档库里的某篇文档**的引用，附件是用户直接
 * 丢进这条需求的原始文件（截图 / PDF / Excel…），只在需求这里存在。
 *
 * 落盘策略见 `getRequirementAttachmentsDir`：库里存元信息，文件本体在
 * `<应用数据目录>/requirement-attachments/<需求 id>/` 下。
 *
 * 需求正文里粘贴的截图**也算一种附件**（`source: 'paste'`）：这样「需求相关附件」
 * 只有一个入口、一处展示，用户不必分辨「图在正文里 / 文件在附件里」。
 */
export interface RequirementAttachment {
  id: string
  /** 展示用文件名（用户上传时的原名） */
  name: string
  mimeType: string
  /** 字节数 */
  size: number
  /** 磁盘上的绝对路径（文件被用户手工删掉时路径不变，但读图会失败） */
  filePath: string
  /** 图片可直接渲染的本地协议地址（`forge-requirement-attachment://local/...`）；非图片为空串 */
  url: string
  /** 附件来源：正文里粘贴的截图 / 通过「+」添加的文件 */
  source: RequirementAttachmentSource
  createdAt: string
}

export type RequirementAttachmentSource = 'paste' | 'file'

export interface RequirementRecord {
  id: string
  title: string
  /** 需求正文（Markdown 原文，按纯文本编辑与预览） */
  description: string
  status: RequirementStatus
  priority: RequirementPriority
  /**
   * 需求开始时间（UTC ISO 字符串，空串表示「未填写」）。
   *
   * 与 createdAt 不是一回事：createdAt 是「这条记录被建出来的时间」，
   * 开始时间是「这件事真正开工的时间」，中间可能隔着几天的排期。
   *
   * 默认为空。状态切到「进行中」时必须已填写 —— 已经在做的事没有开工时间，
   * 排期上是无解的，校验见 requirementStatusMissingDate。
   */
  startedAt: string
  /**
   * 需求结束时间（UTC ISO 字符串，空串表示「未填写」）。
   *
   * 状态切到「已完成」时必须已填写，否则「完成」这个动作没有时间落点。
   */
  endedAt: string
  sessions: RequirementSessionLink[]
  /** 关联的「文档-写作」文档（点击跳转到文档模块打开） */
  documents: RequirementDocumentLink[]
  /**
   * 需求附件（正文粘贴的截图 + 「+」添加的文件）。
   *
   * 与 documents 并列而不是混在一起：文档是引用、附件是本体文件，
   * 两者的打开方式（跳文档模块 vs 系统默认程序 / 放大弹层）完全不同。
   */
  attachments: RequirementAttachment[]
  createdAt: string
  updatedAt: string
}

/** 新建 / 更新需求的入参：只传要改的字段。 */
export interface RequirementDraft {
  title?: string
  description?: string
  status?: RequirementStatus
  priority?: RequirementPriority
  /** 开始时间；传空串表示清空 */
  startedAt?: string
  /** 结束时间；传空串表示清空 */
  endedAt?: string
}

/**
 * 新增附件的入参：文件本体以 base64 交给主进程落盘。
 *
 * 为什么不传本地路径：用户「粘贴截图」时根本拿不到路径（剪贴板里只有 Blob），
 * 只有拖入 / 选择本地文件时才有路径。统一走 base64 之后两条来源共用同一条链路，
 * 落盘位置也由主进程决定（不会被用户的原始文件位置绑住）。
 */
export interface RequirementAttachmentInput {
  name: string
  mimeType: string
  data: string
  /** 不带时按 'file' 处理；正文粘贴的截图传 'paste' */
  source?: RequirementAttachmentSource
}

/**
 * 需求状态对时间的必填校验。
 *
 * 抽成纯函数放在 shared 里，是因为它同时被两处使用：
 *  - 渲染层：点状态按钮时先判断，缺时间就弹提示并聚焦对应的日期输入，
 *    而不是先把状态改过去再报错（那样用户会得到一条自相矛盾的记录）；
 *  - 主进程：落库前再兜一次，防止渲染层漏判 / 多窗口并发绕过界面校验。
 *
 * 规则（按需求方确认后的口径）：
 *  - 「进行中」必须有开始时间 —— 已经在做的事没有开工时间，排期上无解；
 *  - 「已完成」必须有结束时间 —— 「完成」这个动作需要一个时间落点；
 *  - 「待开始」不做任何限制 —— 它本来就是"还没开工"，此时还没有开工时间是正常的，
 *    所以这一档返回 ''（早期版本曾要求开始时间，已按最新口径去掉）。
 *
 * 只对「目标状态」要求：从「进行中」走到「已完成」的过程中，结束时间是到最后一步
 * 才需要填的，切到「进行中」时并不要求它。
 */
export function requirementStatusMissingDate(
  status: RequirementStatus,
  record: { startedAt: string; endedAt: string },
): 'startedAt' | 'endedAt' | '' {
  if (status === 'doing' && !String(record.startedAt ?? '').trim()) return 'startedAt'
  if (status === 'done' && !String(record.endedAt ?? '').trim()) return 'endedAt'
  return ''
}

/** 「绑定会话」候选列表里的一条会话 */
export interface RequirementCandidateSession {
  sessionId: string
  projectId: string
  projectName: string
  title: string
  updatedAt: string
  messageCount: number
  archived: boolean
  /** 该会话是否已绑定到当前需求（已绑定的在候选列表里置灰） */
  bound: boolean
}

/** 候选会话的两个页签：未归档 / 已归档 */
export type RequirementSessionArchiveTab = 'active' | 'archived'

/**
 * 候选会话的分页查询参数。
 *
 * 会话总量在真实使用里会到几百上千条（截图里已经 381 条），一次性全量下发给渲染层
 * 既慢又让弹窗里「滚动找自己」变成体力活，因此过滤与分页都放在主进程：
 *  - `keyword` 匹配会话标题与项目名；
 *  - `tab` 决定只看未归档还是只看已归档（两个页签各自分页）；
 *  - `page` 从 1 开始。
 */
export interface RequirementCandidateSessionQuery {
  requirementId?: string
  keyword?: string
  tab?: RequirementSessionArchiveTab
  page?: number
  pageSize?: number
}

/** 候选会话的一页结果 */
export interface RequirementCandidateSessionPage {
  sessions: RequirementCandidateSession[]
  /** 当前页签在关键字过滤后的总数 */
  total: number
  page: number
  pageSize: number
  /** 未归档 / 已归档的条数（同一次关键字过滤下），用于页签角标 */
  activeTotal: number
  archivedTotal: number
}

/** 「需求关联文档」候选列表里的一篇文档（按空间分组放置） */
export interface RequirementCandidateDocument {
  documentId: string
  spaceId: string
  spaceName: string
  title: string
  updatedAt: string
  charCount: number
  /** 该文档是否已关联到当前需求（已关联的在候选列表里置灰） */
  bound: boolean
}

/** 「需求关联文档」候选列表按文档空间分组 */
export interface RequirementCandidateDocumentGroup {
  spaceId: string
  spaceName: string
  documents: RequirementCandidateDocument[]
}

/** 需求列表的统计信息（列表项上直接展示，避免渲染层自己算） */
export interface RequirementSummaryStats {
  projectCount: number
  sessionCount: number
  archivedSessionCount: number
}

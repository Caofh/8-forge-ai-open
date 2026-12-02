import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WorkflowDefinition } from '../../shared/workflow/types'
import { WORKFLOW_SHARE_API as WORKFLOW_SHARE_ENDPOINT } from '../../shared/config/endpoints'
import type {
  WorkflowSharePublishResult,
  WorkflowShareReceiveResult,
  WorkflowShareRecord,
} from '../../shared/workflow/share'
import { getWorkflowsDir } from '../app/paths'
import {
  createWorkflowFromImport,
  ensureUniqueWorkflowName,
  getWorkflow,
} from './storage'

/**
 * 「工作流分享」：把本地工作流的**整体**（标题 / 描述 / 版本 / 节点 / 连线 / 变量 / 每个节点的
 * 位置，也就是 `WorkflowDefinition` 的全部字段）推到线上，拿回一个秘钥；
 * 收方输入秘钥即可把这条工作流复制到自己的机器上。
 *
 * 接口实现：服务端 `8ForgeAi/workflowShare` 控制器
 *
 *   POST /8ForgeAi/workflowShare/add       { workflow_title, workflow_content } → data.share_key
 *   POST /8ForgeAi/workflowShare/update    { share_key, workflow_title?, workflow_content? }
 *   POST /8ForgeAi/workflowShare/resetKey  { share_key }                        → data.share_key（新）
 *   GET  /8ForgeAi/workflowShare/get?share_key=                                 → data.list[0]
 *
 * 若干约束来自接口自身实现，不是猜测（与文档分享同源，见 electron/documents/online-document.ts）：
 *
 * 1. **必须带 `test=1`**。路由上挂了 `tokenParse` 中间件，取不到 `header.token` 时直接返回
 *    `header中请传入token`；而中间件第一句就是 `if (para.test == 1)`。客户端没有 token 可传，
 *    只能走这个免鉴权开关。
 *
 * 2. **入参是白名单**。多带一个字段就被整体拒绝（`存在不允许的字段: xxx`），
 *    所以 `share_key / workflow_title / workflow_content` 之外的任何字段都不能发。
 *
 * 3. **秘钥由服务端生成**，客户端不参与生成、也无法预先知道它 —— 只有 add 的响应里才有。
 *
 * 4. **`workflow_content` 存的是客户端的完整 JSON 原样**（服务端不解析），
 *    因此这里序列化一次即可：不做「抽字段」之类的裁剪，否则收方拿到的工作流会缺东西
 *    （少一个节点位置都会让画布塌成一堆重叠的节点）。
 *
 * 5. **标题是 varchar(255)**（`workflow_title`）。MySQL 非严格模式下超长写入是**静默截断**，
 *    接口照样返回成功。所以在推之前自己按同一把尺子收口，界面展示的就是云端真实存的值
 *    （与 shared/documents/md-document-title.ts 对 md 文档的处理同一个理由）。
 *
 * 记账（哪个本地工作流对应哪把秘钥）落在**工作流目录旁边**的 `.workflow-shares`：
 * 不塞进工作流 JSON 里，是因为工作流文件是用户资产（备份 / 复制 / 版本快照），
 * 而这份对应关系只是本机缓存 —— 丢了顶多多建一条线上记录，不该污染用户数据。
 */
const WORKFLOW_SHARE_API = (process.env['8_FORGE_WORKFLOW_SHARE_API'] || '').trim()
  || WORKFLOW_SHARE_ENDPOINT

/** 请求超时：分享是一次用户可感知的显式动作，不能让界面无限转圈。 */
const REQUEST_TIMEOUT_MS = 15000

/**
 * 服务端 `workflow_title varchar(255)` 对应的字符数上限。
 *
 * 按**码点**截断（`Array.from`）而不是 `String.prototype.slice`：工作流标题里若有 emoji，
 * slice 会把代理对切成两半，落到数据库里就是半个字符。
 */
const WORKFLOW_TITLE_MAX_CHARS = 255

/** 记账文件名：以 `.` 开头（不进用户视线），扩展名故意不是 `.json`（避开按后缀遍历的逻辑）。 */
const SHARE_MAP_FILENAME = '.workflow-shares'

interface WorkflowShareResponse {
  data?: {
    share_key?: unknown
    workflow_title?: unknown
    list?: Array<{
      share_key?: unknown
      workflow_title?: unknown
      workflow_content?: unknown
    }>
    affectedRows?: number
    changedRows?: number
  }
  msg?: string
  code?: number
  status?: string
}

/* ------------------------------------------------------------ 记账文件读写 */

function shareMapPath(): string {
  return path.join(getWorkflowsDir(), SHARE_MAP_FILENAME)
}

function normalizeRecord(value: unknown): WorkflowShareRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const shareKey = String(raw.shareKey ?? '').trim()
  if (!shareKey) return null
  return {
    workflowId: String(raw.workflowId ?? '').trim(),
    shareKey,
    title: typeof raw.title === 'string' ? raw.title : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

type ShareMap = Record<string, WorkflowShareRecord>

function readShareMap(): ShareMap {
  try {
    const text = fs.readFileSync(shareMapPath(), 'utf-8')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: ShareMap = {}
    for (const [workflowId, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = normalizeRecord(value)
      if (record) map[workflowId] = { ...record, workflowId }
    }
    return map
  } catch {
    // 文件不存在 / 被删 / 内容损坏：都当成「还没分享过」。代价只是下一次分享会多建一条
    // 线上记录，不会影响本地工作流。
    return {}
  }
}

function writeShareMap(map: ShareMap): void {
  const target = shareMapPath()
  // 先写临时文件再改名：中途被杀时原文件仍是完整的上一版。
  const temp = `${target}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(map, null, 2), 'utf-8')
  fs.renameSync(temp, target)
}

/* ------------------------------------------------------------------ 工具 */

function truncateWorkflowTitle(raw: string): string {
  const chars = Array.from(String(raw ?? '').trim())
  return chars.length <= WORKFLOW_TITLE_MAX_CHARS
    ? chars.join('')
    : chars.slice(0, WORKFLOW_TITLE_MAX_CHARS).join('')
}

function normalizeTitle(raw: string, fallback: string): string {
  return truncateWorkflowTitle(raw) || truncateWorkflowTitle(fallback)
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 解析接口响应。
 *
 * 失败一律抛 `Error`，message 优先透传接口的 `msg`：接口的失败文案本身已经很清楚
 * （`参数错误(请传入workflow_content)` / `分享秘钥不存在或已失效`），再包一层只会更难定位。
 */
async function readPayload(response: Response): Promise<WorkflowShareResponse> {
  if (response.status >= 500) throw new Error(`接口不可用：HTTP ${response.status}`)
  let payload: WorkflowShareResponse
  try {
    payload = (await response.json()) as WorkflowShareResponse
  } catch {
    throw new Error('接口返回的不是合法 JSON')
  }
  if (payload.status !== 'success') {
    throw new Error(payload.msg || `接口返回失败（HTTP ${response.status}）`)
  }
  return payload
}

function requireShareKey(payload: WorkflowShareResponse): string {
  const key = String(payload.data?.share_key ?? '').trim()
  if (!key) throw new Error('接口未返回分享秘钥')
  return key
}

/* ------------------------------------------------------------------ 对外动作 */

/**
 * 「分享给朋友」：把工作流整体推到线上。
 *
 * 顺序与「先更新还是先新建」的判定：
 *  - 记账里有这把秘钥 → 走 update（**秘钥不变**，已经发出去的秘钥继续有效，收方重新输入即可
 *    拿到最新内容）。这里能用「秘钥」当更新凭据而不是 id，是因为秘钥在服务端有唯一索引，
 *    且收方与分享方共用同一把。
 *  - update 报「秘钥不存在或已失效」（线上记录被删、或秘钥被重置过）→ 记账已经过期，
 *    回退到 add 新建，并覆盖记账。否则用户会卡在一个永远更新不上去的旧秘钥上。
 *
 * 标题每次都发：服务端把它当普通字段存，空标题在列表里就是一行没有名字的记录，
 * 因此标题为空时退到 `fallbackTitle`（调用方传本地工作流名）。
 */
export async function publishWorkflowShare(workflow: WorkflowDefinition): Promise<WorkflowSharePublishResult> {
  const title = normalizeTitle(workflow.name, '未命名工作流')
  // 完整 JSON 原样发送（见文件头第 4 点）：收方要拿到一模一样的工作流，不做任何裁剪。
  const content = JSON.stringify(workflow)
  const map = readShareMap()
  const existing = map[workflow.id]

  let shareKey: string
  let created: boolean

  if (existing) {
    try {
      await pushWorkflowShare(existing.shareKey, title, content)
      shareKey = existing.shareKey
      created = false
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 只有「线上那条已经没了」才回退到新建；网络失败重试一次会新建出重复记录，
      // 反而更容易让用户以为分享成功了。文案与接口保持一致（见 controller 的 fail 文案）。
      if (!message.includes('不存在或已失效')) throw error
      shareKey = await createWorkflowShare(title, content)
      created = true
    }
  } else {
    shareKey = await createWorkflowShare(title, content)
    created = true
  }

  const updatedAt = new Date().toISOString()
  map[workflow.id] = { workflowId: workflow.id, shareKey, title, updatedAt }
  writeShareMap(map)

  return { shareKey, created, title, updatedAt }
}

/** 新建线上记录，返回服务端生成的秘钥（add 的唯一出口）。 */
async function createWorkflowShare(title: string, content: string): Promise<string> {
  return withTimeout(async (signal) => {
    const response = await fetch(`${WORKFLOW_SHARE_API}/add?test=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ workflow_title: title, workflow_content: content }),
      cache: 'no-store',
      signal,
    })
    return requireShareKey(await readPayload(response))
  })
}

/**
 * 更新线上那条记录（秘钥不变）。
 *
 * 注意别把 `share_key` 当「可写字段」传进 body 却指望它改秘钥 —— 更新接口用它定位记录，
 * **不修改**它；换秘钥是 `resetKey` 的职责。
 */
async function pushWorkflowShare(shareKey: string, title: string, content: string): Promise<void> {
  await withTimeout(async (signal) => {
    const response = await fetch(`${WORKFLOW_SHARE_API}/update?test=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ share_key: shareKey, workflow_title: title, workflow_content: content }),
      cache: 'no-store',
      signal,
    })
    await readPayload(response)
  })
}

/**
 * 重置秘钥：换一把新的，旧秘钥立即失效。
 *
 * 重置**不动内容**（服务端只改 share_key 一列），所以收方凭新秘钥取到的是同一份工作流。
 * 本地记账同步更新，下一次「分享给朋友」就是更新这一条，不会另起一份。
 */
export async function resetWorkflowShareKey(workflowId: string): Promise<string> {
  const map = readShareMap()
  const existing = map[workflowId]
  if (!existing) throw new Error('该工作流还没有分享过，请先分享')

  const nextKey = await withTimeout(async (signal) => {
    const response = await fetch(`${WORKFLOW_SHARE_API}/resetKey?test=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ share_key: existing.shareKey }),
      cache: 'no-store',
      signal,
    })
    return requireShareKey(await readPayload(response))
  })

  map[workflowId] = { ...existing, shareKey: nextKey, updatedAt: new Date().toISOString() }
  writeShareMap(map)
  return nextKey
}

/** 已分享时返回这把秘钥（分享弹窗据此展示当前秘钥）；从未分享过返回 null。 */
export function getWorkflowShare(workflowId: string): WorkflowShareRecord | null {
  const record = readShareMap()[workflowId]
  return record ? { ...record } : null
}

/**
 * 「接收来自朋友的分享」：按秘钥把工作流取回并**新建**成本机的一条工作流。
 *
 * 三个关键决定：
 *
 * 1. **取回的 id 必须换掉。** 线上那份 `workflow_content` 里的 `id` 是**分享方的本地 id**，
 *    直接落库会与本机已有工作流撞 id（同一台机器上先分享再接收就必然撞），
 *    后果是拿到的不是新工作流，而是把本机那条覆盖成朋友的内容。
 *    因此这里重新生成 id，并把内部的 `createdAt` 也重置为当前时间。
 *
 * 2. **同名不覆盖，改名共存**（`ensureUniqueWorkflowName`）。接收动作的语义是「多一条」，
 *    不是「替换本机已有的同名工作流」；悄悄覆盖掉用户自己的东西是最不可接受的失败方式。
 *
 * 3. **内容必须能解析成合法工作流**，否则拒绝落库：一条 `nodes` 为空 / 结构不对的记录
 *    存进本地，用户点开只会看到空白画布，还得自己去找问题出在哪。
 */
export async function receiveWorkflowShare(rawKey: string): Promise<WorkflowShareReceiveResult> {
  const shareKey = String(rawKey ?? '').trim()
  if (!shareKey) throw new Error('请输入分享秘钥')

  const payload = await withTimeout(async (signal) => {
    const response = await fetch(
      `${WORKFLOW_SHARE_API}/get?share_key=${encodeURIComponent(shareKey)}&test=1`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal,
      },
    )
    return readPayload(response)
  })

  const record = payload.data?.list?.[0]
  if (!record) throw new Error('分享秘钥不存在或已失效，请与朋友确认')

  const content = String(record.workflow_content ?? '')
  let imported: WorkflowDefinition
  try {
    imported = JSON.parse(content) as WorkflowDefinition
  } catch {
    throw new Error('线上工作流内容已损坏，无法接收')
  }
  if (!imported || typeof imported !== 'object' || !Array.isArray(imported.nodes) || !imported.nodes.length) {
    throw new Error('线上工作流内容不完整，无法接收')
  }

  const cloudTitle = String(record.workflow_title ?? '').trim()
  const fallbackName = imported.name?.trim() || cloudTitle || '接收的工作流'
  const name = ensureUniqueWorkflowName(fallbackName)
  const workflow = createWorkflowFromImport(imported, name)
  const saved = getWorkflow(workflow.id)
  return { workflowId: workflow.id, name: saved?.name ?? name, title: cloudTitle }
}

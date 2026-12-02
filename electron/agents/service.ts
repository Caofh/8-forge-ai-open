import { app, BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AgentErrors } from '../../shared/agents/errors'
import type { AgentCodeReviewCancelOptions, AgentCodeReviewOptions, AgentCodeReviewPreview, AgentCodeReviewResult, AgentCodeReviewScope, AgentCloneProjectOptions, AgentCloneProjectResult, AgentCommitGitChangesOptions, AgentFollowUpSuggestRequest, AgentFollowUpSuggestResult, AgentGenerateBranchNameOptions, AgentGenerateGitCommitOptions, AgentGitBranchDeleteOptions, AgentGitBranchDeleteResult, AgentGitMergeOptions, AgentGitMergeResult, AgentLocateBrowserDomPayload, AgentLocateBrowserDomResult, AgentTechnicalDocDraft, AgentTranslateTextResult, ScreenshotTaskResultPayload } from '../../shared/bridge/ipc'
import type { SendMessagePayload } from '../../shared/agents/attachments'
import {
  buildAnthropicUserContent,
  buildOpenAIUserContent,
  isPersistedImageAttachment,
} from '../../shared/agents/attachments'
import type { CacheClearLogsResidual, CacheClearLogsResult, CacheClearLogsSummary } from '../../shared/agents/cache-clear'
import { clearSessionRuntimeLogs as clearSessionRuntimeLogsImpl, readSessionStorageSummary, readSessionLogStorageBytes } from './sql-DB/session-db'
import { hasPendingSqliteRemovals } from './sql-DB/db-path'
import { countLoadedSqliteModelLogs, countSqliteModelLogs, hasPendingModelLogDiskRelease, readSqliteModelLogStorageBytes } from './model-log-db'
import {
  createModelProfile,
  getActiveModel,
  modelReasoningEffortParam,
  normalizeCoreAgent,
  parseModelRequestParams,
  DEFAULT_CORE_AGENT,
  type AgentScreenshotTask,
} from '../../shared/agents/types'
import {
  resolveScreenshotTargetLanguage,
  type ScreenshotTargetLanguageId,
} from '../../shared/agents/screenshot-languages'
import type {
  AgentChildSession,
  AgentSession,
  AgentTrustDepth,
  ChatMessage,
  CoreAgentMode,
  ExternalModelConfigCandidate,
  GitTreeBranchNode,
  GitTreeCommit,
  GitTreeCommitAnalysis,
  GitTreeCommitDetail,
  GitTreeCommitLogResult,
  GitTreeCommitMark,
  GitTreeCurrentBranchResult,
  GitTreeData,
  GitTreeLocalBranchesResult,
  GitTreeRemoteBranchesResult,
  GitTreeBranchUpstreamResult,
  GitTreeAllBranchUpstreamResult,
  GitTreeSetBranchUpstreamOptions,
  GitTreeSetBranchUpstreamResult,
  GitTreeFileChange,
  GitTreeProjectSummary,
  GitTreeSearchOptions,
  GitTreeSearchResponse,
  GitTreeCommitRefSearchOptions,
  GitTreeStashApplyOptions,
  GitTreeStashCreateOptions,
  GitTreeStashDropOptions,
  GitTreeStashItem,
  GitTreeStatusItem,
  GitTreeWorkspaceCommitOptions,
  GitTreeWorkspaceHunkDiscardOptions,
  ModelProfile,
  MessageAttachment as AgentMessageAttachment,
  ParallelRequirementsData,
  ProjectCommonPrompt,
  ProjectPresetTaskDraft,
  ProjectPresetTaskRunResult,
} from '../../shared/agents/types'
import {
  ANTHROPIC_AGENT_TOOLS,
  buildAgentSystemPrompt,
  buildAgentVolatileContext,
  OPENAI_AGENT_TOOLS,
  type AgentPromptLocale,
} from '../../shared/agents/tools'
import { getAgentProjectContext } from './project-context'
import { loadEnabledSkillCatalog, loadRelevantSkillSlices } from './skill-loader'
import { parseTextToolCalls, stripTextToolCalls } from '../../shared/agents/text-tool-call'
import { AGENT_ASK_TOOL_NAME } from '../../shared/agents/ask-user'
import { dismissPendingAsks } from './ask-user'
import { runAgentTurn } from './turn-runner'
import type { TurnMetrics } from './turn-runner'
import { queueFinishNow, queueUserSupplement, clearTurnInjection, clearTurnIntervention } from './turn-injection'
import type { AgentTurnInjectionAck } from '../../shared/agents/user-injection'
import {
  createProjectPresetTaskItem,
  createProject,
  createProjectGroupItem,
  addWorktreeProject,
  deleteProjectPresetTaskItem,
  getActiveProject,
  getParallelRequirements,
  getProject,
  listProjectGroups,
  listProjectPresetTasks,
  listProjects,
  loadWorkspace,
  removeProjectGroup,
  renameProjectGroup,
  reorderProjectGroupProjects,
  reorderProjectGroups,
  reorderProjects,
  removeProject,
  renameProject,
  saveParallelRequirements,
  setActiveProject,
  setProjectCommonPrompts,
  setProjectCoreAgent,
  setProjectCustomPrompt,
  setProjectEnabledSkills,
  setProjectGroup,
  setProjectMemory,
  updateProjectPresetTaskItem,
} from './project-storage'
import { resolveProjectCoreAgent } from '../../shared/agents/types'
import { isLikelyGitRemoteUrl, repositoryNameFromUrl } from '../../shared/agents/clone-url'
import {
  archiveChildSession,
  archiveSession,
  createSession,
  deleteSession,
  loadChildSession,
  getArchivedSessionDetail,
  listArchivedSessions,
  listSessions,
  loadAgentConfig,
  loadSession,
  loadSessionSaveOverlay,
  moveSessionToProject,
  renameSession,
  restoreArchivedSession,
  saveAgentConfig,
  saveSession,
  setSessionModel,
} from './storage'
import { clearAllSqliteModelLogs } from './model-log-db'
import { loadRuntimeEventsSince } from './runtime/event-store'
import { recordRuntimeEvent } from './runtime/recorder'
import {
  dedupeModelProfiles,
  hasCompleteModelConfig,
  scanExternalModelConfigs as scanExternalModelConfigsFromDisk,
} from './external-model-config'
import { fileChangesFromToolRuns } from './tools/file-change-parse'
import {
  collectTurnFileChanges,
  snapshotWorkspaceFiles,
} from './tools/workspace-diff'
import {
  createSkill,
  deleteProjectSkill,
  deleteSkill,
  getProjectSkill,
  getProjectSkillsDir,
  getSkill,
  getSkillsDirPath,
  listProjectSkills,
  listSkills,
  updateSkill,
  updateSkillEntryPath,
} from './skill-storage'
import type {
  SkillCreatePayload,
  SkillImportResult,
  SkillPackagePreview,
  SkillUpdatePayload,
} from '../../shared/agents/skill-types'
import {
  importSkillPackage as importSkillPackageFromZip,
  previewSkillPackage as previewSkillPackageFromZip,
} from './skill-import'
import {
  forgetSkillMarketVersion,
  installSkillMarketItemAsync,
  listSkillMarket,
  setSkillMarketItemEnabled,
  uninstallSkillMarketItem,
  upgradeSkillMarketItemAsync,
} from './skill-market'
import {
  installMcpMarketItemAsync,
  listMcpMarket,
  uninstallMcpMarketItem,
} from './mcp-market'
import type { ProjectResourceCreatePayload, ProjectResourceUpdatePayload } from '../../shared/agents/resource-types'
import {
  copyProjectResource,
  createProjectResource,
  deleteProjectResource,
  downloadProjectResource,
  getProjectResource,
  getProjectResourcesDir,
  listProjectResources,
  updateProjectResource,
} from './resource-storage'
import type { McpImportOptions, McpServerUpdatePayload, McpCallToolPayload } from '../../shared/agents/mcp-types'
import type { DataRecordDraft } from '../../shared/agents/data-records'
import { mcpService } from './mcp-service'
import {
  createCodeReviewRule,
  deleteCodeReviewRule,
  listCodeReviewRules,
  updateCodeReviewRule,
} from './code-review-rule-storage'
import {
  createDataRecord,
  deleteDataRecord,
  listAgentDataRecordCatalog,
  listDataRecords,
  updateDataRecord,
} from './data-record-storage'
import { buildTerminalTitle, openMacTerminal, runCommand } from './tools/shell'
import { executeAgentTool } from './tools/executor'
import { workflowService } from '../workflow/service'
import { listAgentWorkflowCatalog } from '../workflow/catalog'
import { parseRunInputJson } from '../../shared/workflow/run-input'
import { getAgentsDir } from '../app/paths'
import { buildAnthropicMessagesUrl, buildOpenAIChatUrl } from './url'
import { agentFetch, httpStatusLabel } from './http'
import { readAnthropicSseEvents, readSseJsonPayloads } from './stream/sse-reader'
import {
  createModelLogRequestId,
  logModelManualAbort,
  logModelRequest,
  logModelResponse,
} from './model-logger'
import {
  getGitTreeRepoByProjectId,
  getGitTreeSelectionState,
  listGitTreeCommitMarks,
  createGitTreeCommitMark,
  deleteGitTreeCommitMark,
  markGitTreeRepoOpened,
  saveGitTreeSelectionState,
  syncGitTreeProjects,
  updateGitTreeRepoSummary,
} from './git-tree-db'
import {
  deleteProjectGitRemote,
  getProjectGitRemote as readProjectGitRemoteRecord,
  saveProjectGitRemote,
} from './sql-DB/project-git-db'
import * as git from './nodegit-engine'

function now() {
  return new Date().toISOString()
}

const sessionTrustDepths = new Map<string, AgentTrustDepth>()
const GIT_BRANCH_NAME_GENERATE_TIMEOUT_MS = 45_000
const GIT_COMMIT_MESSAGE_GENERATE_TIMEOUT_MS = 120_000
const GIT_COMMIT_SUMMARY_MAX_CHARS = 24_000
const GIT_TREE_COMMIT_LOG_PAGE_SIZE = 240
const DOM_SOURCE_LOCATE_TIMEOUT_MS = 75_000
const DOM_SOURCE_MAX_CANDIDATES = 24
const DOM_SOURCE_MAX_FILE_BYTES = 1_000_000
const DOM_SOURCE_EXTENSIONS = new Set(['.vue', '.tsx', '.jsx', '.ts', '.js', '.html', '.svelte', '.astro'])
const MODEL_TURN_TIMEOUT_MS = 60 * 60_000
const MODEL_TURN_TIMEOUT_MESSAGE = AgentErrors.MODEL_TURN_TIMEOUT
const MODEL_TURN_TIMEOUT_RETRY_ATTEMPTS = 5
const MODEL_TURN_TIMEOUT_RETRY_BASE_DELAY_MS = 1_000
const CODE_REVIEW_PREPARATION_TTL_MS = 10 * 60_000
const CODE_REVIEW_PREPARATION_MAX_ENTRIES = 4
const CODE_REVIEW_MAX_RULES_CHARS = 64 * 1024
// 单次 CR 模型调用的 diff 文本上限。超过该值时按文件分批喂给模型，
// 避免超大 diff 被塞进单次请求导致模型服务端流式断连（terminated other side closed）。
const CODE_REVIEW_CHUNK_MAX_BYTES = 400 * 1024
// 代码图谱上下文（graphContext）在每批 prompt 中都会出现，必须限制其大小，
// 避免单个请求因图谱输出过大而超出模型上下文上限。
const CODE_REVIEW_GRAPH_CONTEXT_MAX_CHARS = 40 * 1024
// 多批模式下，传给后续批次的「前批结论」上下文上限：只保留最近若干批的结论，
// 防止批次数较多时前批结论无限累积，把单个请求撑爆。
const CODE_REVIEW_PREVIOUS_REVIEWS_MAX_CHARS = 32 * 1024
const CODE_REVIEW_PREVIOUS_REVIEWS_BATCHES = 4
const codeReviewPreparations = new Map<string, {
  projectId: string
  sourceBranch: string
  targetBranch: string
  sourceOid: string
  targetOid: string
  scope: AgentCodeReviewScope
  preview: AgentCodeReviewPreview
  expiresAt: number
}>()

function pruneCodeReviewPreparations() {
  const now = Date.now()
  for (const [id, preparation] of codeReviewPreparations) {
    if (preparation.expiresAt <= now) codeReviewPreparations.delete(id)
  }
}

function trimCodeReviewPreparations() {
  while (codeReviewPreparations.size >= CODE_REVIEW_PREPARATION_MAX_ENTRIES) {
    const oldestId = codeReviewPreparations.keys().next().value as string | undefined
    if (!oldestId) break
    codeReviewPreparations.delete(oldestId)
  }
}

let sendAgentMessage: ((sessionId: string, payload: SendMessagePayload) => Promise<AgentSession>) | null = null

export function getSessionTrustDepth(sessionId: string, fallback: AgentTrustDepth = 'full'): AgentTrustDepth {
  return sessionTrustDepths.get(sessionId) ?? fallback
}

function makeMessage(
  role: ChatMessage['role'],
  content: string,
  options?: {
    reasoning?: string
    toolRuns?: ChatMessage['toolRuns']
    attachments?: ChatMessage['attachments']
    fileChanges?: ChatMessage['fileChanges']
    tokenUsage?: ChatMessage['tokenUsage']
    slashChips?: ChatMessage['slashChips']
    durationMs?: ChatMessage['durationMs']
    modelRounds?: ChatMessage['modelRounds']
    turnIntervention?: ChatMessage['turnIntervention']
  },
): ChatMessage {
  return {
    id: crypto.randomUUID(),
    role,
    content,
    reasoning: options?.reasoning,
    createdAt: now(),
    toolRuns: options?.toolRuns,
    attachments: options?.attachments,
    fileChanges: options?.fileChanges,
    tokenUsage: options?.tokenUsage,
    slashChips: options?.slashChips,
    durationMs: options?.durationMs,
    modelRounds: options?.modelRounds,
    turnIntervention: options?.turnIntervention,
  }
}

function sameAttachments(a?: ChatMessage['attachments'], b?: ChatMessage['attachments']) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
}

function appendUserMessageOnce(
  messages: ChatMessage[],
  content: string,
  attachments?: ChatMessage['attachments'],
  slashChips?: ChatMessage['slashChips'],
) {
  const last = messages[messages.length - 1]
  if (
    last?.role === 'user'
    && last.content === content
    && sameAttachments(last.attachments, attachments)
  ) {
    return last
  }
  const userMessage = makeMessage('user', content, {
    attachments,
    slashChips: slashChips?.length ? slashChips : undefined,
  })
  messages.push(userMessage)
  return userMessage
}

function lastUserMessageIndex(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return i
  }
  return -1
}

function replaceLastUserMessage(
  messages: ChatMessage[],
  messageId: string,
  content: string,
  attachments?: ChatMessage['attachments'],
  slashChips?: ChatMessage['slashChips'],
) {
  const index = lastUserMessageIndex(messages)
  if (index < 0 || messages[index]?.id !== messageId) {
    throw new Error('Only the latest user message can be edited.')
  }

  const original = messages[index]
  const nextAttachments = attachments === undefined ? original.attachments : attachments
  const nextSlashChips = slashChips === undefined ? original.slashChips : slashChips
  const userMessage = makeMessage('user', content, {
    attachments: nextAttachments,
    slashChips: nextSlashChips?.length ? nextSlashChips : undefined,
  })
  messages.splice(index, messages.length - index, userMessage)
  return userMessage
}

function modelRequestParams(model: ModelProfile): Record<string, unknown> {
  const reasoningEffort = modelReasoningEffortParam(model)
  return {
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...parseModelRequestParams(model),
  }
}

function sanitizeCommitMessage(text: string) {
  return text
    .replace(/^```(?:\w+)?/i, '')
    .replace(/```$/i, '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^[-*]\s+/, '')
    .replace(/^['"]|['"]$/g, '')
    .slice(0, 120)
    .trim() ?? ''
}

function sanitizeBranchSegment(value: string) {
  const normalized = value
    .trim()
    .replace(/^```(?:\w+)?/i, '')
    .replace(/```$/i, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/^\/+/, '')
    .replace(/^8ForgeCache\//i, '')
    .replace(/[\s_]+/g, '-')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\.\.+/g, '.')
    .replace(/^[./-]+|[./-]+$/g, '')
    .slice(0, 56)
  return normalized || `req-${Date.now().toString(36)}`
}

function formatGeneratedBranchName(value: string, title: string) {
  return `/8ForgeCache/${sanitizeBranchSegment(value || title)}`
}

function uniqueGeneratedBranchName(branch: string, existingBranches: string[] = []) {
  const existing = new Set(existingBranches.map((item) => item.trim()).filter(Boolean))
  if (!existing.has(branch)) return branch
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${branch}-${index}`
    if (!existing.has(candidate)) return candidate
  }
  return `${branch}-${Date.now().toString(36)}`
}

function sanitizeTranslatedText(text: string) {
  return text
    .replace(/^```(?:\w+)?/i, '')
    .replace(/```$/i, '')
    .replace(/^翻译[:：]\s*/i, '')
    .trim()
}

/**
 * 拆开 `data:image/png;base64,xxxx` 形式的图片 dataURL。
 *
 * 容错点：模型接口对 mime 很挑（Anthropic 只认 image/png、image/jpeg 等白名单），
 * 因此解析不到时回落到 image/png——截图本身就是 PNG（screencapture 固定 -t png）。
 */
function parseImageDataUrl(dataUrl: unknown): { mimeType: string; base64: string } {
  // 入参可能来自渲染层（缺失 / null / 非字符串），这里先挡住，
  // 否则会抛出「Cannot read properties of null (reading 'trim')」这种内部错误，
  // 泄漏到 UI 上既看不懂也不可行动。
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    return { mimeType: 'image/png', base64: '' }
  }
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl.trim())
  if (!match) return { mimeType: 'image/png', base64: '' }
  return { mimeType: match[1] || 'image/png', base64: match[2] ?? '' }
}

/**
 * 只去掉**开头**的壳：` ```markdown ` 围栏与「以下是图片中的文字：」这类开场白。
 *
 * 为什么不能直接被 sanitizeScreenshotText 取代（哪怕它做的事更全）：流式过程中
 * 文本是一段段到的，尾部那半句 ` ``` ` 还不成立，用它去壳会把中间内容当尾部围栏
 * 切掉。因此流式路径只用这个「只动开头」的版本，尾部清理留给最终结果
 *（见 createScreenshotStreamPublisher 的说明）。
 */
function stripScreenshotPreamble(text: string, task: AgentScreenshotTask) {
  /*
   * 'ask'（临时问 AI）**一个字符都不动**。
   *
   * ocr / translate 的产物是「材料的转写」，模型爱加 ` ``` ` 围栏与「以下是…文字：」
   * 这类开场白，必须去掉。而问AI 的产物是**回答**：它很可能整段就是一段代码
   * （用户问「这段报错怎么修」），此时开头的 ` ```ts ` 不是壳、是内容 ——
   * 去掉它等于把代码变成裸文本，复制回去根本不能跑。
   */
  if (task === 'ask') return text

  let result = text
    .replace(/^\s*```(?:\w+)?\s*/i, '')
    .replace(/^\s+/, '')

  if (task === 'ocr') {
    result = result.replace(/^(以下是|图片中的|提取的)?(图中的|图片里的)?文字[:：]\s*/i, '')
  } else {
    result = result.replace(/^(以下|这是)?(图片中的文字)?(的)?(翻译|译文)[:：]\s*/i, '')
  }
  return result
}

/**
 * 清理截图任务的返回文本。
 *
 * 视觉模型很爱加壳：` ```markdown ` 围栏、`以下是图片中的文字：` 这类开场白。
 * OCR 与翻译都必须只留正文，否则用户复制走的就是一段带解释的文字。
 *
 * 开头与尾部的清理分别复用在流式路径里用到的同一套正则（stripScreenshotPreamble
 * 负责开头），避免「流式看到的去壳规则」与「最终落地的去壳规则」各写一份而漂移。
 *
 * 'ask'（问AI）只做 trim：回答里的围栏是内容（一段代码），去掉尾围栏会让代码块残缺
 * （见 stripScreenshotPreamble 里 'ask' 的说明）。
 */
function sanitizeScreenshotText(text: string, task: AgentScreenshotTask) {
  if (task === 'ask') return text.trim()
  const withoutTailFence = text
    .replace(/\s*```\s*$/i, '')
    .trim()
  return stripScreenshotPreamble(withoutTailFence, task).trim()
}

function baiduTranslateCredentials() {
  const appId = process.env.BAIDU_TRANSLATE_APP_ID || process.env.BAIDU_TRANSLATE_APPID || ''
  const secret = process.env.BAIDU_TRANSLATE_SECRET || process.env.BAIDU_TRANSLATE_KEY || ''
  if (!appId.trim() || !secret.trim()) return null
  return { appId: appId.trim(), secret: secret.trim() }
}

function translationTargetLanguage(text: string) {
  const cjkChars = text.match(/[\u3400-\u9fff]/g)?.length ?? 0
  const letters = text.match(/[A-Za-z]/g)?.length ?? 0
  return cjkChars > letters ? 'en' : 'zh'
}

async function translateTextWithBaidu(text: string) {
  const credentials = baiduTranslateCredentials()
  if (!credentials) return ''

  const query = text.slice(0, 4000)
  const salt = String(Date.now())
  const sign = createHash('md5')
    .update(`${credentials.appId}${query}${salt}${credentials.secret}`)
    .digest('hex')
  const params = new URLSearchParams({
    q: query,
    from: 'auto',
    to: translationTargetLanguage(query),
    appid: credentials.appId,
    salt,
    sign,
  })

  const res = await fetch('https://fanyi-api.baidu.com/api/trans/vip/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })
  if (!res.ok) throw new Error(res.statusText)
  const body = await res.json() as {
    error_code?: string
    error_msg?: string
    trans_result?: Array<{ dst?: string }>
  }
  if (body.error_code) throw new Error(body.error_msg || body.error_code)
  return sanitizeTranslatedText(body.trans_result?.map((item) => item.dst ?? '').join('\n') ?? '')
}

async function translateTextWithModel(model: ModelProfile, text: string) {
  const target = translationTargetLanguage(text) === 'zh' ? 'Simplified Chinese' : 'English'
  const result = await requestVisionCompletion(model, {
    system: TRANSLATION_SYSTEM_PROMPT(target),
    userContent: text.slice(0, 4000),
  })
  return sanitizeTranslatedText(result)
}

/** 翻译任务的 system prompt：文本与截图共用，保证两条入口的译文口径一致。 */
function TRANSLATION_SYSTEM_PROMPT(target: string) {
  return [
    'You are a precise translation engine.',
    `Translate the user text into ${target}.`,
    'Preserve meaning, formatting, inline code, numbers, and proper nouns.',
    'Return only the translated text, with no explanations.',
  ].join(' ')
}

/** 视觉内容：OpenAI 是 `image_url` dataURL，Anthropic 是 base64 source —— 与附件发送同一套拼装。 */
type VisionUserContent = string | ReturnType<typeof buildOpenAIUserContent> | ReturnType<typeof buildAnthropicUserContent>

interface VisionCompletionRequest {
  system: string
  /** 纯文本任务传字符串；带图任务传 `build*UserContent` 的产物（文本 + 图片数组）。 */
  userContent: VisionUserContent
  maxTokens?: number
}

/**
 * 一次「非流式」的多模态补全。
 *
 * 为什么把协议分支单独抽出来：截图浮层的两个按钮（提取文字 / AI翻译）和既有的
 * 纯文本翻译必须是**同一套**请求形状，否则很容易出现「翻译能用、截图翻译报 400」。
 * 这里只负责拼 body 与取文本，提示词由调用方给。
 */
/**
 * 视觉任务的重试预算。
 * 为什么必须有重试：网关在服务繁忙时返回的正是 **HTTP 500**，而 500 的 `statusText`
 * 在语言规范里就叫 `"Internal Server Error"`——截图浮层上那句报错就是这么来的
 *（已在 model-logs.sqlite 里取到 4 条真实记录，见下面 `describeVisionFailure` 的注释）。
 * 这类失败是**瞬时的**（实测同一请求紧接着重发即成功），不重试就会让用户白点一次。
 */
const VISION_MAX_ATTEMPTS = 3
/** 视觉请求超时：实测正常 2.5~5s，偶发挂起（HTTP 200 已回头但响应体永不返回），90s 足够区分。 */
const VISION_TIMEOUT_MS = 90_000

/**
 * 判定「瞬时、值得重试」的视觉请求失败。
 *
 * 依据来自 model-logs.sqlite 的真实记录（2026-10-15T02:19~02:21 共 4 条 HTTP 500）：
 *   {"error":{"code":"service_unavailable_error",
 *             "message":"Service is too busy. We advise users to temporarily switch ..."}}
 * 即网关过载，属可重试类别。429 同理；网络类错误（连接被重置）也一并纳入。
 *
 * 刻意**不**重试 4xx 业务错误（401 鉴权、400 参数、404 模型不存在）——重试只会
 * 让用户多等三倍时间，且结果必然相同。
 */
function isRetryableVisionFailure(status: number, message: string): boolean {
  if (status === 429 || status >= 500) return true
  if (status !== 0) return false
  const text = message.toLowerCase()
  return [
    'fetch failed',
    'econnreset',
    'econnrefused',
    'socket hang up',
    'other side closed',
    'terminated',
    'network',
    'timeout',
    'aborted',
  ].some((pattern) => text.includes(pattern))
}

/**
 * 把网关的错误响应体转成一句人话。
 *
 * 为什么不能让 `throw new Error(res.statusText)`：`statusText` 只有状态行里的
 * 固定短语（500 → "Internal Server Error"），**不含网关给的原因**，用户看到它
 * 既不知道发生了什么、也不知道能做什么。网关其实把原因放在 body 里：
 *   {"error":{"code":"service_unavailable_error","message":"Service is too busy..."}}
 * 这里按 OpenAI / Anthropic 两种常见形状取值，取不到再退回 statusText。
 */
async function describeVisionFailure(res: Response): Promise<string> {
  let detail = ''
  try {
    const text = await res.text()
    if (text) {
      try {
        const parsed = JSON.parse(text) as {
          error?: { message?: string; code?: string } | string
          message?: string
          msg?: string
        }
        const nested = typeof parsed.error === 'object' ? parsed.error : undefined
        detail = nested?.message
          ?? (typeof parsed.error === 'string' ? parsed.error : '')
          ?? parsed.message
          ?? parsed.msg
          ?? ''
        if (!detail && nested?.code) detail = nested.code
      } catch {
        // 非 JSON（网关 502 时的 HTML 错误页等）：截断后当文本用。
        detail = text.trim().slice(0, 200)
      }
    }
  } catch {
    // 读体失败（连接中断）时保持空串，由调用方退回 statusText。
  }
  return detail || httpStatusLabel(res)
}

/**
 * 合成多个中止信号（任一触发即整体触发）。
 *
 * ── 为什么要自己拼而不是 AbortSignal.any ──────────────────────────────────
 * `AbortSignal.any` 依赖运行时版本，而这里只有「超时 + 用户停止」两个信号要合，
 * 手写十来行即可，不必让这个最底层的请求函数依赖新 API。
 */
function anyAbortSignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const signal of signals) {
    if (signal.aborted) {
      abort()
      break
    }
    signal.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

/**
 * 一次视觉请求（含超时、错误体解析与瞬时失败重试）。
 *
 * 用 AbortSignal.timeout 而不是只在调用方兜底，是因为实测存在「HTTP 200 已回头、
 * 响应体永不返回」这一形态（并发 12 条时命中 3~11 条），没有超时就会永久挂起。
 *
 * `consume` 负责「怎么把响应体变成文本」：非流式是 `res.json()` 后取字段，
 * 流式是逐块读 SSE 并把增量交给回调。两种形态共用这里的超时 / 错误体解析 /
 * 重试预算，避免「流式那套没接超时」这类两套实现各自漂移的问题。
 *
 * `hasProduced` 是流式路径的重试闸门：一旦已经吐出过增量，重试会让用户看到
 * 两段拼接的译文（前文重复），此时宁可直接失败也不要重来。非流式不传该参数。
 */
async function requestVisionWithRetry<T = string>(
  url: string,
  headers: Record<string, string>,
  requestBody: unknown,
  consume: (res: Response) => Promise<T>,
  options?: {
    hasProduced?: () => boolean
    /**
     * 调用方的中止信号（「问AI」页的停止按钮）。
     *
     * 与超时信号区别对待：超时要重试、要报「模型响应超时」；用户主动停止则要
     * **立刻**收工、并把 `ABORTED` 一路抛回去（上层据此显示「已停止」而不是报错）。
     * 两者合成后在下层拿到的是同一个 `AbortError`，因此必须在 catch 里先判
     * `options.signal.aborted`，否则用户点停止会看到「模型响应超时」。
     */
    signal?: AbortSignal
  },
): Promise<T> {
  let lastError: Error = new Error(AgentErrors.SCREENSHOT_FAILED)
  let lastStatus = 0

  for (let attempt = 1; attempt <= VISION_MAX_ATTEMPTS; attempt += 1) {
    // 停止发生在重试间隙：直接收工，不要再发一次请求（否则按钮看起来失灵）。
    if (options?.signal?.aborted) throw new Error(AgentErrors.ABORTED)
    // 分类放在 try 内、**抛出放在 try 外**：若把「重试用尽后的 throw」写在 try 里，
    // 它会被自己的 catch 接住再分类一遍，4xx 的文案里出现 "network"/"timeout"
    // 等字样时会被误判成可重试——这是一类很难复现的双重分类 bug。
    let outcome: { kind: 'ok'; text: T } | { kind: 'fail'; status: number; detail: string } | { kind: 'retry'; status: number; detail: string }
    try {
      const timeoutSignal = AbortSignal.timeout(VISION_TIMEOUT_MS)
      const res = await agentFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        // 两份信号合成：超时照旧，用户点「停止」时由 options.signal 立刻打断这次请求
        // （否则按钮按下去要等到超时/流结束才有反应）。
        signal: options?.signal ? anyAbortSignal([timeoutSignal, options.signal]) : timeoutSignal,
      })

      if (res.ok) {
        outcome = { kind: 'ok', text: await consume(res) }
      } else {
        const detail = await describeVisionFailure(res)
        const retryable = isRetryableVisionFailure(res.status, detail)
          && attempt < VISION_MAX_ATTEMPTS
          && !options?.hasProduced?.()
        outcome = retryable
          ? { kind: 'retry', status: res.status, detail }
          : { kind: 'fail', status: res.status, detail }
      }
    } catch (error) {
      /*
       * 用户点了「停止」：先判这一条，再判超时。
       * 两者在下层都是 `AbortError`，顺序反了就会把「我主动停的」显示成
       * 「模型响应超时，请重试」—— 用户会以为服务坏了，再去点一次。
       */
      if (options?.signal?.aborted) throw new Error(AgentErrors.ABORTED)
      const isTimeout = error instanceof Error
        && (error.name === 'TimeoutError' || error.name === 'AbortError')
      const message = isTimeout
        ? AgentErrors.SCREENSHOT_MODEL_TIMEOUT
        : (error instanceof Error ? error.message : String(error))
      const retryable = !isTimeout
        && isRetryableVisionFailure(0, message)
        && attempt < VISION_MAX_ATTEMPTS
        && !options?.hasProduced?.()
      outcome = retryable
        ? { kind: 'retry', status: 0, detail: message }
        : { kind: 'fail', status: 0, detail: message }
    }

    if (outcome.kind === 'ok') return outcome.text

    lastStatus = outcome.status
    lastError = new Error(outcome.detail)

    if (outcome.kind === 'retry') {
      console.warn(`[8-forge-ai] vision request HTTP ${outcome.status || '(无响应)'}, retry ${attempt}/${VISION_MAX_ATTEMPTS - 1}: ${outcome.detail}`)
      // 把信号带进退避等待：否则点了「停止」还要等完这 0.6s×n 才生效。
      await delay(600 * attempt, options?.signal)
      continue
    }

    // 终态失败：超时文案已在上面确定，直接抛出。
    if (outcome.detail === AgentErrors.SCREENSHOT_MODEL_TIMEOUT) throw lastError
    // 网关过载（5xx / 429）重试用尽：给「服务繁忙」专用文案，便于浮层给出可行动提示。
    // 其余（4xx 业务错误）把网关原文透出——含 request_id，方便用户直接找网关侧排查。
    if (lastStatus === 429 || lastStatus >= 500) {
      throw new Error(`${AgentErrors.SCREENSHOT_MODEL_BUSY}:${outcome.detail}`)
    }
    throw lastError
  }

  throw lastError
}

async function requestVisionCompletion(
  model: ModelProfile,
  request: VisionCompletionRequest,
): Promise<string> {
  if (model.protocol === 'anthropic') {
    const requestBody = {
      model: model.modelId,
      max_tokens: request.maxTokens ?? 1600,
      ...modelRequestParams(model),
      system: request.system,
      messages: [{ role: 'user', content: request.userContent }],
      stream: false,
    }
    return requestVisionWithRetry(
      buildAnthropicMessagesUrl(model.baseUrl),
      {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      requestBody,
      async (res) => {
        const body = await res.json() as { content?: Array<{ text?: string }> }
        return body.content?.map((item) => item.text ?? '').join('\n') ?? ''
      },
    )
  }

  const requestBody = {
    model: model.modelId,
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.userContent },
    ],
    ...modelRequestParams(model),
    stream: false,
  }
  return requestVisionWithRetry(
    buildOpenAIChatUrl(model.baseUrl),
    {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    requestBody,
    async (res) => {
      const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
      return body.choices?.[0]?.message?.content ?? ''
    },
  )
}

/**
 * 流式增量发布器：把模型吐出的原始分片变成「可以直接贴进结果区」的增量。
 *
 * 它只做两件事，都是为了让打字机效果**不会先闪一下壳**：
 *
 *  1. **开头闸门**：视觉模型常常先吐 `` ```markdown `` 或「以下是图片中的文字：」。
 *     这些字符是逐段到达的，直接放行的话用户会先看到壳、随后又被抹掉。因此开头
 *     先攒够 PREAMBLE_GUARD_CHARS 个字符（或先遇到换行）再判定一次，把壳一刀去掉，
 *     之后才逐字符放行。
 *  2. **透传**：判定完成后不再改动正文。**尾部**的围栏（`` ``` ``）刻意不在这里处理：
 *     它多半出现在最后一片里，处理它就得把一段文本扣在手里不发，代价是打字机在收尾
 *     时「卡一下」。而最终结果（screenshot:task-result）会用 sanitizeScreenshotText
 *     覆盖整段文本，那一帧的围栏根本来不及被看清。
 *
 * 判定「够不够判定开头」为什么用长度 + 换行两个条件：壳最长也就十来字符
 *（`` ```markdown\n `` 或「以下是图片中的文字：」），32 个字符足够；而一旦遇到换行，
 * 说明壳没有出现、正文已经开始了，此时不必再等满 32 个字符，避免译文开头被压住。
 */
const SCREENSHOT_PREAMBLE_GUARD_CHARS = 32

interface ScreenshotStreamPublisher {
  /** 收到一个模型分片；只有「判定完成」之后的正文才会放行。 */
  push: (chunk: string) => void
  /** 本次流是否已经吐过内容（重试闸门用）。 */
  hasProduced: () => boolean
}

function createScreenshotStreamPublisher(
  task: AgentScreenshotTask,
  emit?: (delta: string) => void,
): ScreenshotStreamPublisher {
  /** 已收到的原始文本：只用于开头的去壳判定，判定完成后就不再累积（避免长译文白占内存） */
  let raw = ''
  /** 开头判定是否已完成（完成后正文原样透传） */
  let released = false
  /** 是否真的往界面放过内容：重试闸门看的是它，而不是 released */
  let emitted = false

  const emitDelta = (delta: string) => {
    if (!delta) return
    emitted = true
    emit?.(delta)
  }

  return {
    /** 收到一个模型分片；只有「判定完成」之后的正文才会经 emit 放行。 */
    push(chunk: string) {
      if (!emit || !chunk) return
      /*
       * 问AI 不做开头判定：它的正文就是回答，没有「壳」要去，
       * 而攒 32 字符再放行会让第一句话延迟一下才出现（问答比翻译更在意这个即时感）。
       * 直接透传。
       */
      if (task === 'ask') {
        emitDelta(chunk)
        return
      }
      if (released) {
        emitDelta(chunk)
        return
      }
      raw += chunk
      if (raw.length < SCREENSHOT_PREAMBLE_GUARD_CHARS && !raw.includes('\n')) return
      released = true
      // 判定完成这一片里可能已经带着正文（例如首批就是「以下是文字：正文」），
      // 一并放行，否则这段正文要等下一个分片才出现。
      const body = stripScreenshotPreamble(raw, task)
      raw = ''
      emitDelta(body)
    },
    /**
     * 本次流是否已经往界面放过内容（重试闸门用）。
     *
     * 判据是「放过内容」而不是「判定完成」：若首批是纯壳（去壳后为空），
     * 此时重试是完全安全的（界面还没有任何东西），不该被闸门挡掉。
     */
    hasProduced() {
      return emitted
    },
  }
}

/**
 * 一次「流式」的多模态补全：逐分片交给 `publisher`（去壳后转发给界面），返回值仍是完整文本。
 *
 * 为什么截图任务要流式：视觉请求实测 2.5~5s，非流式下这段等待期界面只能显示
 * 「翻译中…」，用户无法判断是卡住了还是在跑。改成流式后，译文随着模型产出逐段出现，
 * 等待被感知为「正在写」。
 *
 * 与 requestVisionCompletion 共用 requestVisionWithRetry（超时、错误体解析、
 * 瞬时失败重试），只有「怎么把响应体读成文本」这一处分叉。
 *
 * `reasoning` 通道（OpenAI 的 reasoning_content / Anthropic 的 thinking_delta）
 * **刻意丢弃**：这个任务的产物是「译文」，思考过程混进去会让用户复制走一段自述。
 * 非流式路径下网关有时会把思考塞进 content（表现为译文里出现「我已经掌握了…」），
 * 流式路径按 delta 类型取字段，正好把这类污染挡在门外。
 */
async function streamVisionCompletion(
  model: ModelProfile,
  request: VisionCompletionRequest,
  publisher?: ScreenshotStreamPublisher,
): Promise<string> {
  if (model.protocol === 'anthropic') {
    const requestBody = {
      model: model.modelId,
      max_tokens: request.maxTokens ?? 1600,
      ...modelRequestParams(model),
      system: request.system,
      messages: [{ role: 'user', content: request.userContent }],
      stream: true,
    }
    return requestVisionWithRetry(
      buildAnthropicMessagesUrl(model.baseUrl),
      {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      requestBody,
      async (res) => {
        if (!res.body) throw new Error(AgentErrors.SCREENSHOT_FAILED)
        let text = ''
        for await (const { event, data } of readAnthropicSseEvents(res.body)) {
          if (event !== 'content_block_delta') continue
          const delta = data.delta as { type?: string; text?: string } | undefined
          if (delta?.type !== 'text_delta' || !delta.text) continue
          text += delta.text
          publisher?.push(delta.text)
        }
        return text
      },
      { hasProduced: () => publisher?.hasProduced() ?? false },
    )
  }

  const requestBody = {
    model: model.modelId,
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.userContent },
    ],
    ...modelRequestParams(model),
    stream: true,
  }
  return requestVisionWithRetry(
    buildOpenAIChatUrl(model.baseUrl),
    {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    requestBody,
    async (res) => {
      if (!res.body) throw new Error(AgentErrors.SCREENSHOT_FAILED)
      let text = ''
      for await (const payload of readSseJsonPayloads(res.body)) {
        const delta = (payload.choices as Array<{ delta?: { content?: string | null } }> | undefined)?.[0]?.delta
        if (typeof delta?.content !== 'string' || !delta.content) continue
        text += delta.content
        publisher?.push(delta.content)
      }
      return text
    },
    { hasProduced: () => publisher?.hasProduced() ?? false },
  )
}

/**
 * 问AI 使用的工具集：**与主 Agent 完全相同**（`OPENAI_AGENT_TOOLS` / `ANTHROPIC_AGENT_TOOLS`）。
 *
 * ── 为什么从「只有 web_search」改成「全部」（2026-10-23 第二次修复）──────────
 * 上一版只挑了只读的 `web_search`，理由是「小卡片没有审批 UI，随手提问不该能改盘」。
 * 这个取舍是错的：它把「问AI」变成了一个阉割版助手 —— 用户问「打开 terminal 执行
 * echo success」，模型只能回「我没有操作系统的执行权限」。用户看到的是「模型没能力」，
 * 而实际上是**我们没给它工具**。用户明确要求：「把 ai-agent 内的传给模型的各种内置
 * 工具、skill、mcp 等都同步作为参考，都需要」。
 *
 * ── 于是这里的取舍反过来 ──────────────────────────────────────────────────
 * 工具集一字不改地复用主 Agent 的那份定义（`shared/agents/tools.ts`），因此以后主链路
 * 加/改工具，这个面板自动跟随，不存在「第二份工具清单慢慢漂移」。执行也复用同一条
 * `executeAgentTool`（见 runAskTool），工作区取当前激活项目 —— 与主链路同一个 cwd，
 * 所以 `read_file` / `run_command` / `write_file` 的语义和 agent 完全一致。
 *
 * ── 副作用怎么办 ──────────────────────────────────────────────────────────
 * 主链路在 trustDepth='ask' 时会弹审批框，那个框挂在 AgentPanel 上；小卡片没有承载物，
 * 也没法在 2 秒的流式问答里停下来等用户点。这里的选择是「按 full 信任执行」，代价是
 * 一次提问确实可能改动工作区 —— 与用户「都需要」的要求一致，而且这个入口是用户自己
 * 按快捷键、自己写的指令，不是外部输入触发的。
 *
 * ── 唯一被排除的工具：ask-me（2026-11-11）─────────────────────────────────
 * 「问一句再答」需要一张把答案送回本次工具调用的卡片，而卡片只能挂在会话消息流里。
 * 小卡片既没有会话 id 也没有承载提问的位置（用户在按 Esc 就已经关掉它了），
 * 放进去只会稳定拿到一句「未作答（不可用）」，还会骗模型「问了却没人答」。
 * 因此这里从名单里剔掉这一个 —— 主链路 `OPENAI_AGENT_TOOLS` 本身不受影响。
 */
const ASK_TOOL_NAMES = OPENAI_AGENT_TOOLS
  .map((tool) => tool.function.name)
  .filter((name) => name !== AGENT_ASK_TOOL_NAME)
const ASK_TOOL_NAME_SET = new Set<string>(ASK_TOOL_NAMES)
/*
 * 发给模型的工具定义也要一起剔：只从「可执行名单」里删掉、却仍把定义递过去，
 * 模型会看得见它、调它，然后收到一句 `unknown tool` —— 那种失败最容易被它
 * 理解成「环境坏了」，转而向用户解释一通。
 */
const ASK_OPENAI_TOOLS = OPENAI_AGENT_TOOLS.filter(
  (tool) => tool.function.name !== AGENT_ASK_TOOL_NAME,
)
const ASK_ANTHROPIC_TOOLS = ANTHROPIC_AGENT_TOOLS.filter(
  (tool) => tool.name !== AGENT_ASK_TOOL_NAME,
)

/**
 * 工具轮上限。
 *
 * ── 为什么从 3 提到 10（2026-10-23）──────────────────────────────────────
 * 3 轮只够「查一次 → 补查一次 → 作答」，那是**只给 web_search** 时的预算。工具集
 * 变成完整的一套之后，一个多步任务（「看下这个文件哪里报错 → 改掉 → 跑一下测试」）
 * 光工具轮就能用掉 5~6 轮，3 轮会让它在**任务做到一半**时被强制收口，交出一句
 * 「我已经帮你改好了」而其实没跑测试。
 *
 * ── 为什么仍然有上限 ────────────────────────────────────────────────────
 * 这是「随手问一句」的形态，不是长任务：主链路给的是 500 轮（见 MAX_TOOL_ITERATIONS），
 * 那套预算是为「跑一整个需求」设计的，放在 420px 的小卡片上会把一次提问拖成几分钟，
 * 而卡片只有一块滚动区。10 轮足够覆盖常见的多步任务，又不至于失控。
 */
const ASK_MAX_TOOL_ROUNDS = 10

/**
 * 拼「问AI」系统提示词时给 MCP 工具目录的预算（毫秒）。
 *
 * 见 runAskTask 里 Promise.race 的说明：超时只是这份目录缺席，不该让一次随手提问
 * 卡在「拉起所有 MCP server 再看第一个字」上。
 */
const ASK_MCP_CATALOG_TIMEOUT_MS = 2500

/**
 * 「问AI」的工作目录：**当前用户的主目录**（等价 `cd ~`），刻意不与任何项目关联
 *（需求 2026-10-23，第二次调整为 2026-10-26）。
 *
 * ── 为什么从系统根目录改回主目录 ──────────────────────────────────────────
 * 上一版用 `path.parse(process.cwd()).root`（POSIX 上是 `/`）。「不关联项目」这一点
 * 达成了，但代价是模型眼里的工作区变成了整个文件系统：
 *   1. 相对路径全部落在 `/` 下（`ls` 出来的是 `Applications`、`System`、`private`），
 *      对「随手问一句」毫无意义，反而让模型更容易去猜 `/src/App.vue` 这类路径；
 *   2. `file-tools.ts` 的逃逸检查是 `relativePath.startsWith('..')`，root 为 `/` 时
 *      任何绝对路径都算「在根之内」，等于把读写面放开到整个磁盘 —— 而这张卡片
 *      没有审批 UI（按 full 信任执行），风险不对等。
 * 主目录是「用户自己的地方」与「不是某个仓库」的交点：相对路径落在用户自己的文件里
 *（`Documents/notes.md`），越出主目录的绝对路径仍会被同一道检查挡住。
 *
 * 用 `os.homedir()` 而不是 `process.env.HOME`：后者在 GUI 启动的 Electron 里可能
 * 为空或指向别处，取系统账户信息更稳。
 *
 * 这个值会进四处（见 runAskTask）：system prompt 的项目环境块、Skill 目录、
 * MCP 目录、以及工具执行时的 cwd。四处必须是同一个值，否则会出现「模型被告知在 ~
 * 但 read_file 在别处解析」这种自相矛盾的状态。
 */
const ASK_WORKSPACE_ROOT = os.homedir()

/**
 * 单个工具的等待上限（毫秒）。
 *
 * ── 为什么需要（2026-10-23）──────────────────────────────────────────────
 * 有的工具会**一直等下去**：`open_terminal` 默认 `waitForClose=true`（等用户把
 * Terminal 窗口关掉），`sidebar_open_subconversation` 要等子会话出结果。虽然现在有
 * 停止按钮（用户能中止），但「一直停在『正在执行 open_terminal…』」这种状态本身没有
 * 信息量：用户点下去之后既拿不到回答、也没法判断是卡住还是真在跑，先给个时限更实用。
 *
 * ── 超时之后做什么 ────────────────────────────────────────────────────────
 * 不抛错，而是把「工具已启动、仍在等待」作为工具结果回给模型，让它据此作答
 *（例如「已经在 Terminal 里跑起来了」）。比起让整次提问失败，这是用户更想要的结局。
 * 注意这里**不杀**那个工具：Terminal 该继续开着，只是这一问不再等它。
 */
const ASK_TOOL_TIMEOUT_MS = 60_000

/**
 * 首字放行阈值（与 SCREENSHOT_PREAMBLE_GUARD_CHARS 同一套思路）。
 *
 * 工具轮的模型常常先写一句「我查一下今天的天气」再发 tool_call。那句话不该出现在
 * 最终回答里，但它**已经流到界面上**就收不回来了。因此这里把每轮正文先攒一小段：
 * 攒满这个长度（或出现换行）说明「这就是正文」，直接放行；在此之前只要看到
 * tool_call 就把这段整体丢掉（见 createAskRoundSink）。
 */
const ASK_PREAMBLE_GUARD_CHARS = 48

interface AskToolCall {
  id: string
  name: string
  args: string
  /**
   * 这个调用是从**正文文本**里解析出来的（`[Tool call: …]`），而不是原生 tool_calls。
   *
   * 两者回填方式必须不同：原生调用回填成结构化的 `tool_use` / `tool` 消息，
   * 而文本调用只能回填成「assistant 一句文字 + user 一段工具结果」——
   * 对端根本没开 tools（降级路径），塞结构化消息只会再被拒一次。
   */
  viaText?: boolean
}

/**
 * 单轮的「正文放行」决策器。
 *
 * onText 收到正文分片，mute 表示本轮是工具轮（已攒的那段直接丢弃），
 * finish 在轮结束时做最终裁决 —— 只有「非工具轮」才会把攒下的正文放出去。
 *
 * `withTools` 为 false 时**直接透传**：这一轮本来就给不了工具，模型不可能再发
 * tool_call，「先攒 48 字再放行」只会白等几百毫秒。这也保证最终答案那一段
 * 仍然是从第一个字节就开始显示的。
 */
function createAskRoundSink(publisher: ScreenshotStreamPublisher, withTools = true) {
  let buffered = ''
  let passthrough = !withTools
  let muted = false

  /**
   * 文本形态的工具调用标记（`[Tool call: web_search({...})]`）。
   *
   * 部分网关/模型不发原生 tool_calls，而是把调用写成一段文本（主 Agent 链路也为此
   * 做了兜底，见 shared/agents/text-tool-call.ts）。这类文本一旦流到界面上，用户就会
   * 看到一行「[Tool call: …]」，因此在这里就先判一次：命中即静音，不让它出现。
   */
  const TEXT_TOOL_CALL_HINT = /\[Tool call:/i

  const flush = () => {
    if (!buffered) return
    publisher.push(buffered)
    buffered = ''
  }

  return {
    onText(delta: string) {
      if (!delta || muted) return
      if (TEXT_TOOL_CALL_HINT.test(delta)) {
        muted = true
        buffered = ''
        return
      }
      if (passthrough) {
        publisher.push(delta)
        return
      }
      buffered += delta
      /*
       * 标记可能被切成几个分片（「[Tool」+「 call: web_search…」），单看 delta 判不出来，
       * 因此在**攒着的那段**上再判一次。
       */
      if (TEXT_TOOL_CALL_HINT.test(buffered)) {
        muted = true
        buffered = ''
        return
      }
      if (buffered.length >= ASK_PREAMBLE_GUARD_CHARS || buffered.includes('\n')) {
        passthrough = true
        flush()
      }
    },
    /** 本轮出现工具调用：此前的正文属于「我查一下」这类铺垫，丢弃。 */
    mute() {
      muted = true
      buffered = ''
    },
    finish(hasToolCalls: boolean) {
      if (hasToolCalls) {
        muted = true
        buffered = ''
        return
      }
      flush()
    },
    /**
     * 是否已有「还没放行」的正文。
     *
     * 重试闸门要把它算进来：这些字节虽未上屏，但下一次重试会**追加到同一个缓冲区**，
     * 一旦重试就会把开头重复一遍（「今天武汉」+「今天武汉天气…」）。宁可失败也不重来。
     */
    hasPending() {
      return buffered.length > 0
    },
    /**
     * 用户中途点「停止」时把攒着的正文放出去。
     *
     * 只在 `passthrough` 为真时放：那时这段已经是**确认的正文**（攒满 48 字或已见换行），
     * 只是还没到 flush 的时机；不放就会丢掉最后几十个字，而停止后的内容正是用户要留的。
     * 反过来若还没进入 passthrough（还在首字保护窗口内），这段可能是「我查一下…」这类
     * 铺垫甚至半截 `[Tool call:` 标记，丢掉比显示出来更合适。
     */
    flushOnAbort() {
      if (!passthrough) return
      flush()
    },
  }
}

/**
 * 执行一次工具调用。非白名单 / 抛错都转成文本回给模型，而不是让整次问答失败。
 *
 * `workspaceRoot` 必须传：工具集现在是完整的一套，`read_file` / `run_command` /
 * `write_file` / `search_replace` 全都按「工作区根目录」解析路径。不传的话
 * `getAgentProjectContext(undefined)` 会把 cwd 落到应用安装目录（见 project-context.ts），
 * 于是「读一下 src/App.vue」会去 ApplicationRoot 里找 —— 文件不存在，模型只会回一句
 * 「这个文件不存在」，而用户明明正开着那个项目。
 */
async function runAskTool(
  call: AskToolCall,
  workspaceRoot?: string,
  onActivity?: (tool: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!ASK_TOOL_NAME_SET.has(call.name)) {
    return `Error: unknown tool "${call.name}". Call only the tools listed in the tool definitions.`
  }
  /*
   * 先报「正在执行 X」再执行：工具可能要跑十几秒（测试、构建、拉 MCP），
   * 没有这一步的话卡片上从头到尾只有一句「正在查询…」，用户分辨不出在干活还是卡死。
   */
  onActivity?.(call.name)
  try {
    /*
     * ── signal 为什么必须传下去（2026-10-23 加停止按钮）─────────────────────
     * 用户点「停止」时，正在跑的 `run_command` / `web_search` / `open_terminal`
     * 才是真正「占着进程」的那一环。只打断模型请求的话，这些子进程会在后台继续跑
     * 到结束（`run_command` 的超时是 20 分钟），用户点了停止却看到 terminal 还在动。
     * 传下去之后 `runCommand` 会 kill 整个进程组（见 tools/shell.ts 的 killProcessTree）。
     *
     * 不支持 signal 的工具（MCP / 侧栏 / 文件类）会忽略它，那部分只能等它自己返回；
     * `Promise.race` 里的停止分支负责让**这一问**立刻收工，不再等它。
     */
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
    /*
     * 三个候选里谁先到谁说了算：工具本身 / 60s 上限 / 用户点停止。
     * 没有 signal 时不放第三个候选 —— 一个永不 settle 的 promise 会让
     * `Promise.race` 白白挂着一个监听器，而且没有任何意义。
     */
    const candidates: Array<Promise<string>> = [
      executeAgentTool(call.name, call.args, workspaceRoot, signal),
      new Promise<string>((resolve) => setTimeout(
        () => resolve(`The tool "${call.name}" is still running and did not return within ${Math.round(ASK_TOOL_TIMEOUT_MS / 1000)}s. It has already been started; answer the user based on what you know so far, and mention that the operation is still in progress.`),
        ASK_TOOL_TIMEOUT_MS,
      )),
    ]
    if (signal) {
      candidates.push(new Promise<string>((_, reject) => {
        const onAbort = () => reject(new Error(AgentErrors.ABORTED))
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    return await Promise.race(candidates)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    /*
     * 用户主动停止：必须**抛出去**，不能像别的工具失败那样转成一句给模型看的文本。
     * 转成文本的话，模型会把它当成「工具没成功」继续作答，循环也就不会停 ——
     * 用户点了停止，界面上却继续出现回答。
     */
    if (message === AgentErrors.ABORTED || signal?.aborted) throw new Error(AgentErrors.ABORTED)
    /*
     * 搜索失败在这里是**给模型看的**（它会据此决定是换个词再查还是直接作答），
     * 所以不能把 `agent.errors.*` 这种给 UI 翻译用的错误码原样递过去 ——
     * 模型看不懂，只能干巴巴地回一句「搜索失败」。这里翻成一句它能行动的英文。
     */
    if (message.includes(AgentErrors.SEARCH_BLOCKED)) {
      return 'Error: the search provider returned a verification page (rate limited). Try one more search with different keywords, or answer from what you already know and say the result may be outdated.'
    }
    if (message.includes(AgentErrors.SEARCH_NO_RESULTS)) {
      return 'Error: the search returned no results. Try different keywords once; if it still fails, answer from what you already know.'
    }
    if (message.includes(AgentErrors.SEARCH_QUERY_EMPTY)) {
      return 'Error: empty query. Call web_search again with a non-empty "query" string.'
    }
    return `Error: ${message}`
  }
}

/**
 * 是否该为「网关不认 tools」降级重试。
 *
 * 只认「像参数/能力被拒」的那一类失败：
 *   - 已经吐过字（含攒在缓冲区里还没放行的）→ 不降级，重来会把回答开头重复一遍；
 *   - 超时 / 网关繁忙（429·5xx）→ 不降级，那不是 tools 的问题，
 *     再走一遍只会让用户多等一轮（这些都是 requestVisionWithRetry 里已经重试过的终态）。
 */
function shouldFallbackToPlainChat(
  error: unknown,
  publisher: ScreenshotStreamPublisher,
  sink: ReturnType<typeof createAskRoundSink> | null,
): boolean {
  if (publisher.hasProduced() || sink?.hasPending()) return false
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes(AgentErrors.SCREENSHOT_MODEL_BUSY)) return false
  if (message.includes(AgentErrors.SCREENSHOT_MODEL_TIMEOUT)) return false
  if (message.includes(AgentErrors.ABORTED)) return false
  return true
}

/**
 * 问AI 的补全：带内置工具的流式循环。
 *
 * 单轮形状与 streamVisionCompletion 一致（超时 / 错误体 / 重试共用
 * requestVisionWithRetry），差别只在「带 tools」与「收到 tool_call 就再来一轮」。
 *
 * 最后一轮**不带工具**：模型若把工具当拐杖（连查三轮还想查），这一轮会强制它作答，
 * 而不是把 3 轮预算耗完之后抛一个空回答。
 */
async function streamAskCompletion(
  model: ModelProfile,
  request: VisionCompletionRequest,
  publisher: ScreenshotStreamPublisher,
  workspaceRoot?: string,
  onActivity?: (tool: string) => void,
  /**
   * 用户点「停止」时中止整条问答。
   *
   * 贯穿三层：本次模型请求（fetch）、下一轮请求前的间隙、正在执行的工具。
   * 少了任何一层都会出现「点了停止但还在跑」：只断 fetch 会剩工具，只断工具会
   * 让模型在下一轮接着写。
   */
  signal?: AbortSignal,
): Promise<string> {
  /**
   * 当前这一轮的放行决策器。
   *
   * 重试闸门需要问它「有没有已经收到但还没放行的正文」——那部分字节下不来，
   * 但重试会把开头重复一遍（见 createAskRoundSink 的 hasPending 说明）。
   */
  let activeSink: ReturnType<typeof createAskRoundSink> | null = null
  /**
   * 停止时把「已攒但未放行」的正文补发出去。
   *
   * 一次停止会同时打断两层缓冲：模型请求（fetch）与正文的首字保护（sink 里那 48 字）。
   * 不去动后者的话，用户点停止后界面上会少掉最后几十个字 —— 而那正是他要留下的结尾。
   */
  signal?.addEventListener('abort', () => activeSink?.flushOnAbort(), { once: true })
  const retryOptions = {
    hasProduced: () => publisher.hasProduced() || Boolean(activeSink?.hasPending()),
    // 停止信号要进重试层：否则点「停止」会在下一次退避（600ms×n）之后才生效。
    signal,
  }
  /**
   * 网关/模型是否接受 `tools`。
   *
   * 有的兼容网关对带 tools 的请求直接回 400（它只实现了纯对话接口）。升级前这些
   * 模型是能回答的，因此这里必须在第一轮失败时**退回不带工具**重发一次 ——
   * 否则「加了个联网搜索」会变成「问什么都报错」。降级之后仍然带着系统时间，
   * 所以「今天几号」照样答得出来，只是天气这类实时问题会退回旧行为。
   */
  let toolsSupported = true

  if (model.protocol === 'anthropic') {
    const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
      { role: 'user', content: request.userContent },
    ]

    for (let round = 0; round <= ASK_MAX_TOOL_ROUNDS; round += 1) {
      // 上一轮工具跑完时用户可能已经点了停止：不要再用新的一轮请求把它拉起来。
      if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
      const withTools = toolsSupported && round < ASK_MAX_TOOL_ROUNDS
      // 新一轮请求发出时没有工具在跑（上一轮的工具都已执行完）：清掉卡片上的工具提示，
      // 否则「正在执行 run_command…」会一直挂到模型开始吐字为止。
      onActivity?.('')
      const sink = createAskRoundSink(publisher, withTools)
      activeSink = sink
      const requestBody = {
        model: model.modelId,
        max_tokens: request.maxTokens ?? 2400,
        ...modelRequestParams(model),
        system: request.system,
        ...(withTools ? { tools: ASK_ANTHROPIC_TOOLS } : {}),
        messages,
        stream: true,
      }

      let round1: { text: string; calls: AskToolCall[] }
      try {
        round1 = await requestVisionWithRetry(
          buildAnthropicMessagesUrl(model.baseUrl),
          {
            'Content-Type': 'application/json',
            'x-api-key': model.apiKey,
            'anthropic-version': '2023-06-01',
          },
          requestBody,
          async (res) => {
            if (!res.body) throw new Error(AgentErrors.SCREENSHOT_FAILED)
            let text = ''
            const toolUses = new Map<number, { id: string; name: string; json: string }>()

            for await (const { event, data } of readAnthropicSseEvents(res.body)) {
              if (event === 'content_block_start') {
                const index = data.index as number
                const block = data.content_block as { type?: string; id?: string; name?: string } | undefined
                if (block?.type === 'tool_use') {
                  sink.mute()
                  toolUses.set(index, { id: block.id ?? crypto.randomUUID(), name: block.name ?? '', json: '' })
                }
                continue
              }
              if (event === 'content_block_delta') {
                const index = data.index as number
                const delta = data.delta as { type?: string; text?: string; partial_json?: string } | undefined
                if (delta?.type === 'text_delta' && delta.text) {
                  text += delta.text
                  sink.onText(delta.text)
                } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
                  const acc = toolUses.get(index)
                  if (acc) acc.json += delta.partial_json
                }
                continue
              }
              if (event === 'message_stop') break
            }

            const parsedText = extractAskTextToolCalls(text)
            const nativeCalls = [...toolUses.entries()]
              .sort(([a], [b]) => a - b)
              .map(([, item]) => ({ id: item.id, name: item.name, args: item.json || '{}' }))
              .filter((item) => Boolean(item.name))
            return { text: parsedText.text, calls: [...nativeCalls, ...parsedText.calls] }
          },
          retryOptions,
        )
      } catch (error) {
        /*
         * 只在**首轮**降级：第一轮已经带着 tools 成功过了，说明网关认这个字段，
         * 后续轮再失败就不是「不支持 tools」的问题 —— 重来只会白跑一遍搜索。
         */
        if (!withTools || round > 0 || !shouldFallbackToPlainChat(error, publisher, sink)) throw error
        toolsSupported = false
        console.warn('[8-forge-ai] ask: provider rejected tools, retrying without them:', error instanceof Error ? error.message : error)
        /*
         * 会话要重置回「只有最初那一问」：history 里可能已经留着上一轮的 tool_use /
         * tool_result 块，而不带 tools 的请求再带这些块会被网关二次拒绝 —— 降级就白做了。
         */
        messages.length = 0
        messages.push({ role: 'user', content: request.userContent })
        round = -1
        continue
      }

      if (!round1.calls.length) {
        sink.finish(false)
        return round1.text
      }
      /*
       * 最后一轮不再执行工具：有些模型会把工具调用写成正文（`[Tool call: …]`），
       * 而这一轮压根没给 tools —— 再执行一次就等于把轮次预算吃完然后抛「空回答」，
       * 把已经产出的文字一起丢掉。这里直接把正文交出去。
       */
      if (round >= ASK_MAX_TOOL_ROUNDS) {
        sink.finish(false)
        return round1.text
      }
      sink.finish(true)

      /*
       * 文本形态的调用（降级路径）不能用结构化消息回填：对端本来就不认 tools，
       * 再塞 tool_use / tool_result 只会被拒。改成「assistant 说话 + user 给结果」的
       * 普通对话形状，模型下一轮仍能据此作答。
       */
      if (round1.calls.every((call) => call.viaText)) {
        messages.push({ role: 'assistant', content: round1.text || '(searching)' })
        const blocks: string[] = []
        for (const call of round1.calls) {
          blocks.push(`<result tool="${call.name}" args="${call.args}">\n${await runAskTool(call, workspaceRoot, onActivity, signal)}\n</result>`)
        }
        messages.push({
          role: 'user',
          content: `Tool results (use them to answer, do not repeat them verbatim):\n\n${blocks.join('\n\n')}`,
        })
        continue
      }

      messages.push({
        role: 'assistant',
        content: [
          ...(round1.text ? [{ type: 'text', text: round1.text }] : []),
          ...round1.calls.map((call) => ({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: safeParseToolArgs(call.args),
          })),
        ],
      })

      const results: Array<{ type: 'tool_result'; tool_use_id: string; content: string }> = []
      for (const call of round1.calls) {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: await runAskTool(call, workspaceRoot, onActivity, signal) })
      }
      messages.push({ role: 'user', content: results })
    }

    throw new Error(AgentErrors.EMPTY_RESPONSE)
  }

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: request.system },
    { role: 'user', content: request.userContent },
  ]

  for (let round = 0; round <= ASK_MAX_TOOL_ROUNDS; round += 1) {
    // 与 Anthropic 分支同理：上一轮工具跑完时用户可能已经点了停止。
    if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
    const withTools = toolsSupported && round < ASK_MAX_TOOL_ROUNDS
    // 与 Anthropic 分支同理：新一轮请求发出时没有工具在跑，清掉上一轮的提示。
    onActivity?.('')
    const sink = createAskRoundSink(publisher, withTools)
    activeSink = sink
    const requestBody = {
      model: model.modelId,
      messages,
      ...modelRequestParams(model),
      ...(withTools ? { tools: ASK_OPENAI_TOOLS, tool_choice: 'auto' as const } : {}),
      stream: true,
    }

    let round1: { text: string; calls: AskToolCall[] }
    try {
      round1 = await requestVisionWithRetry(
        buildOpenAIChatUrl(model.baseUrl),
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${model.apiKey}`,
        },
        requestBody,
        async (res) => {
          if (!res.body) throw new Error(AgentErrors.SCREENSHOT_FAILED)
          let text = ''
          const acc = new Map<number, { id: string; name: string; args: string }>()

          for await (const payload of readSseJsonPayloads(res.body)) {
            const choice = (payload.choices as Array<{
              delta?: {
                content?: string | null
                tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
              }
            }> | undefined)?.[0]
            const delta = choice?.delta
            if (!delta) continue

            if (typeof delta.content === 'string' && delta.content) {
              text += delta.content
              sink.onText(delta.content)
            }
            if (delta.tool_calls?.length) {
              sink.mute()
              for (const item of delta.tool_calls) {
                const index = item.index ?? 0
                const current = acc.get(index) ?? { id: '', name: '', args: '' }
                if (item.id) current.id = item.id
                if (item.function?.name) current.name = item.function.name
                if (item.function?.arguments) current.args += item.function.arguments
                acc.set(index, current)
              }
            }
          }

          const parsedText = extractAskTextToolCalls(text)
          const nativeCalls = [...acc.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, item]) => ({ id: item.id || crypto.randomUUID(), name: item.name, args: item.args || '{}' }))
            .filter((item) => Boolean(item.name))
          return { text: parsedText.text, calls: [...nativeCalls, ...parsedText.calls] }
        },
        retryOptions,
      )
    } catch (error) {
      // 与 Anthropic 分支同一套降级：只认首轮失败，且不能重复一次搜索。
      if (!withTools || round > 0 || !shouldFallbackToPlainChat(error, publisher, sink)) throw error
      toolsSupported = false
      console.warn('[8-forge-ai] ask: provider rejected tools, retrying without them:', error instanceof Error ? error.message : error)
      // history 里已有的 assistant.tool_calls / tool 消息在不带 tools 的请求里会被拒；
      // 退回「system + 最初那一问」，重来一遍。
      messages.length = 0
      messages.push({ role: 'system', content: request.system })
      messages.push({ role: 'user', content: request.userContent })
      round = -1
      continue
    }

    if (!round1.calls.length) {
      sink.finish(false)
      return round1.text
    }
    // 与 Anthropic 分支同理：最后一轮没给 tools，模型若仍把调用写成正文，就直接交付正文。
    if (round >= ASK_MAX_TOOL_ROUNDS) {
      sink.finish(false)
      return round1.text
    }
    sink.finish(true)

    // 文本形态的调用（部分网关不支持原生 tool_calls）回填成普通对话，不能用 tool 角色。
    if (round1.calls.every((call) => call.viaText)) {
      messages.push({ role: 'assistant', content: round1.text || '(searching)' })
      const blocks: string[] = []
      for (const call of round1.calls) {
        blocks.push(`<result tool="${call.name}" args="${call.args}">\n${await runAskTool(call, workspaceRoot, onActivity, signal)}\n</result>`)
      }
      messages.push({
        role: 'user',
        content: `Tool results (use them to answer, do not repeat them verbatim):\n\n${blocks.join('\n\n')}`,
      })
      continue
    }

    messages.push({
      role: 'assistant',
      content: round1.text || null,
      tool_calls: round1.calls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.args },
      })),
    })
    for (const call of round1.calls) {
      messages.push({ role: 'tool', tool_call_id: call.id, content: await runAskTool(call, workspaceRoot, onActivity, signal) })
    }
  }

  throw new Error(AgentErrors.EMPTY_RESPONSE)
}

/** 工具参数是模型给的 JSON 串，坏了就按空对象处理（工具侧自己会报缺参）。 */
function safeParseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/**
 * 文本形态工具调用的兜底。
 *
 * 有些网关会把 `web_search` 写成一段正文（`[Tool call: web_search({"query":"…"})]`）
 * 而不是原生 tool_calls。主 Agent 链路对这种形态有兜底（shared/agents/text-tool-call.ts），
 * 这里沿用它，否则「今天天气」在这个小卡片上仍然查不到 —— 只是失败方式从
 * 「我无法获取实时数据」变成了把一段标记原样吐给用户。
 *
 * 返回的 text 已剥掉标记：它作为 assistant 消息回填进下一轮，不能带残留。
 */
function extractAskTextToolCalls(text: string): { text: string; calls: AskToolCall[] } {
  const parsed = parseTextToolCalls(text).filter((call) => ASK_TOOL_NAME_SET.has(call.name))
  if (!parsed.length) return { text, calls: [] }
  return {
    text: stripTextToolCalls(text),
    calls: parsed.map((call) => ({ id: crypto.randomUUID(), name: call.name, args: call.args, viaText: true })),
  }
}

type DomSearchCategory = 'attributesClass' | 'attributesOther' | 'outerHTML' | 'componentName' | 'other'

// DOM 源码定位按 DOM 属性的确定性排序：class 最优先，其次是其他属性，
// 再依次使用 outerHTML、组件名和其他上下文信息。selector 仅作为其他字段的辅助证据，
// 避免它的 CSS 字面形式压过更可靠的 JSX/Vue 属性匹配。
const DOM_SEARCH_CATEGORY_PRIORITY: DomSearchCategory[] = [
  'attributesClass',
  'attributesOther',
  'outerHTML',
  'componentName',
  'other',
]

type DomSourceCandidate = {
  filePath: string
  line: number
  score: number
  evidenceScores: Record<DomSearchCategory, number>
  snippet: string
  evidence: string[]
}

type DomSearchSignal = {
  value: string
  weight: number
  category: DomSearchCategory
  tag?: string
  matcher?: (line: string) => boolean
}

type DomSelectorParts = {
  tag?: string
  ids: string[]
  classes: string[]
  attributes: Array<{ name: string; value?: string }>
}

function parseDomSelector(selector: string): DomSelectorParts {
  const normalized = selector.trim()
  const tag = normalized.match(/^[a-zA-Z][\w:-]*/)?.[0]?.toLowerCase()
  const ids = [...normalized.matchAll(/#([\w-]+)/g)].map((match) => match[1]).filter(Boolean)
  const classes = [...normalized.matchAll(/\.([\w-]+)/g)].map((match) => match[1]).filter(Boolean)
  const attributes: Array<{ name: string; value?: string }> = []
  const attributePattern = /\[\s*([\w:-]+)(?:\s*[~|^$*]?=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/g
  for (const match of normalized.matchAll(attributePattern)) {
    const name = match[1]?.toLowerCase()
    if (!name) continue
    attributes.push({ name, value: match[2] ?? match[3] ?? match[4] })
  }
  return { tag, ids, classes, attributes }
}

function emptyDomEvidenceScores(): Record<DomSearchCategory, number> {
  return {
    attributesClass: 0,
    attributesOther: 0,
    outerHTML: 0,
    componentName: 0,
    other: 0,
  }
}

function compareDomSourceCandidates(left: DomSourceCandidate, right: DomSourceCandidate) {
  for (const category of DOM_SEARCH_CATEGORY_PRIORITY) {
    const difference = right.evidenceScores[category] - left.evidenceScores[category]
    if (difference) return difference
  }
  return right.score - left.score
}

function addDomSignal(
  signals: DomSearchSignal[],
  value: unknown,
  weight: number,
  category: DomSearchSignal['category'],
  options?: Pick<DomSearchSignal, 'tag' | 'matcher'>,
  maxLength = 240,
) {
  if (typeof value !== 'string') return
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (normalized.length < 3) return
  signals.push({
    value: normalized.slice(0, maxLength),
    weight,
    category,
    ...options,
  })
}

function addDomAttributeSignals(
  signals: DomSearchSignal[],
  key: string,
  value: string,
  weight: number,
  category: DomSearchSignal['category'],
  tag?: string,
) {
  const normalizedKey = key.trim().toLowerCase()
  const normalizedValue = value.trim()
  if (!normalizedKey || normalizedValue.length < 3) return
  const aliases = normalizedKey === 'class' ? ['class', 'classname'] : [normalizedKey]
  addDomSignal(signals, normalizedValue, weight, category, {
    tag,
    matcher: (line) => line.includes(normalizedValue.toLowerCase())
      && aliases.some((alias) => line.includes(alias)),
  })
  addDomSignal(signals, normalizedKey, Math.floor(weight * 0.18), category)
}

function extractOuterHtmlOpeningTag(outerHTML: string) {
  const match = outerHTML.match(/<([a-zA-Z][\w:-]*)([^>]*)>/)
  if (!match) return null
  const attributes: Array<{ name: string; value?: string }> = []
  const attributePattern = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  for (const attribute of match[2].matchAll(attributePattern)) {
    const name = attribute[1]?.toLowerCase()
    if (!name || name === match[1].toLowerCase()) continue
    attributes.push({ name, value: attribute[2] ?? attribute[3] ?? attribute[4] })
  }
  return { tag: match[1].toLowerCase(), attributes }
}

function normalizeDomSearchSignals(payload: AgentLocateBrowserDomPayload) {
  const signals: DomSearchSignal[] = []
  const selectorParts = parseDomSelector(payload.selector ?? '')
  const selectorTag = selectorParts.tag || payload.tag?.trim().toLowerCase()

  // selector 只用于补充匹配，不参与高优先级排序；真实 DOM 属性才是首要证据。
  if (selectorTag) {
    addDomSignal(signals, selectorTag, 160, 'other', {
      tag: selectorTag,
      matcher: (line) => new RegExp(`<${selectorTag}(?:\\s|>|/)`, 'i').test(line),
    })
  }
  for (const id of selectorParts.ids) {
    addDomSignal(signals, id, 220, 'other', { tag: selectorTag })
  }
  for (const className of selectorParts.classes) {
    addDomSignal(signals, className, 240, 'other', { tag: selectorTag })
  }
  for (const attribute of selectorParts.attributes) {
    if (attribute.value) {
      addDomAttributeSignals(signals, attribute.name, attribute.value, 220, 'other', selectorTag)
    } else {
      addDomSignal(signals, attribute.name, 120, 'other')
    }
  }
  addDomSignal(signals, payload.selector, 80, 'other')

  for (const [key, value] of Object.entries(payload.attributes ?? {})) {
    const category: DomSearchCategory = key.trim().toLowerCase() === 'class'
      ? 'attributesClass'
      : 'attributesOther'
    addDomAttributeSignals(signals, key, value, category === 'attributesClass' ? 14_000 : 9_000, category, selectorTag)
  }

  const outerTag = extractOuterHtmlOpeningTag(payload.outerHTML ?? '')
  if (outerTag) {
    addDomSignal(signals, outerTag.tag, 1_200, 'outerHTML', {
      tag: outerTag.tag,
      matcher: (line) => new RegExp(`<${outerTag.tag}(?:\\s|>|/)`, 'i').test(line),
    })
    for (const attribute of outerTag.attributes) {
      if (attribute.value) {
        addDomAttributeSignals(signals, attribute.name, attribute.value, 6_000, 'outerHTML', outerTag.tag)
      }
    }
  }

  addDomSignal(signals, payload.componentName, 2_000, 'componentName')
  addDomSignal(signals, payload.text, 180, 'other', undefined, 240)
  // 长文本拆成有辨识度的片段，兼容 DOM innerText 与模板换行/空白差异。
  if (typeof payload.text === 'string') {
    for (const part of payload.text.split(/\s{2,}|[，。！？、；：|]+/).map((item) => item.trim())) {
      addDomSignal(signals, part, 120, 'other', undefined, 100)
    }
  }
  for (const ancestor of payload.ancestorPath ?? []) {
    addDomSignal(signals, ancestor.text, 60, 'other', undefined, 160)
    addDomSignal(signals, ancestor.selector, 40, 'other')
  }

  const seen = new Set<string>()
  return signals.filter((signal) => {
    const key = `${signal.category}:${signal.value.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 48)
}

function recursiveSourceFiles(rootPath: string) {
  const ignored = new Set(['.git', 'node_modules', 'dist', 'dist-electron', 'release', 'coverage', '.next', '.nuxt'])
  const result: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name)) continue
      const absolutePath = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(absolutePath)
      else if (entry.isFile() && DOM_SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        result.push(path.relative(rootPath, absolutePath))
      }
      if (result.length >= 5_000) return
    }
  }
  visit(rootPath)
  return result
}

async function listDomSourceFiles(rootPath: string) {
  const tracked = await git.isGitRepository(rootPath).catch(() => false)
    ? await git.listTrackedFiles(rootPath).catch(() => [])
    : []
  const files = tracked.length ? tracked : recursiveSourceFiles(rootPath)
  return files.filter((filePath) => DOM_SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase()))
}

function sourceFileHintMatches(filePath: string, hint: string) {
  const normalizedFile = filePath.replace(/\\/g, '/')
  const normalizedHint = hint.replace(/^file:\/\//, '').replace(/\\/g, '/')
  return normalizedFile === normalizedHint
    || normalizedFile.endsWith(`/${normalizedHint}`)
    || normalizedHint.endsWith(`/${normalizedFile}`)
}

function candidateSnippet(lines: string[], line: number) {
  const start = Math.max(0, line - 5)
  const end = Math.min(lines.length, line + 6)
  return lines.slice(start, end).map((content, index) => `${start + index + 1}: ${content}`).join('\n')
}

function nearestDomTagStartIndex(lines: string[], matchedIndex: number, tag?: string) {
  if (!tag) return matchedIndex
  const tagPattern = new RegExp(`<${tag}(?:\\s|>|/)`, 'i')
  for (let index = matchedIndex; index >= Math.max(0, matchedIndex - 6); index -= 1) {
    if (tagPattern.test(lines[index])) return index
    if (index < matchedIndex && /[>;]\s*$/.test(lines[index])) break
  }
  return matchedIndex
}

async function collectDomSourceCandidates(payload: AgentLocateBrowserDomPayload) {
  const rootPath = path.resolve(payload.projectRoot)
  const sourceFiles = await listDomSourceFiles(rootPath)
  const signals = normalizeDomSearchSignals(payload)
  const componentName = payload.componentName?.trim().toLowerCase() ?? ''
  const sourceHint = payload.sourceFile?.trim() ?? ''
  const candidates: DomSourceCandidate[] = []

  const inspectFile = async (filePath: string) => {
    const absolutePath = path.resolve(rootPath, filePath)
    if (!absolutePath.startsWith(`${rootPath}${path.sep}`)) return
    const fileStat = statSync(absolutePath, { throwIfNoEntry: false })
    if (!fileStat?.isFile() || fileStat.size > DOM_SOURCE_MAX_FILE_BYTES) return
    const content = await readFile(absolutePath, 'utf8').catch(() => '')
    if (!content) return
    const lines = content.split(/\r?\n/)
    const lowerLines = lines.map((line) => line.toLowerCase())
    const hintMatch = Boolean(sourceHint && sourceFileHintMatches(filePath, sourceHint))
    const componentMatch = Boolean(componentName && path.basename(filePath, path.extname(filePath)).toLowerCase() === componentName)
    const baseScore = (hintMatch ? 500 : 0) + (componentMatch ? 180 : 0)
    const lineScores = new Map<number, {
      score: number
      evidence: Set<string>
      evidenceScores: Record<DomSearchCategory, number>
    }>()

    const addLineScore = (
      line: number,
      score: number,
      evidence: string,
      category: DomSearchCategory = 'other',
    ) => {
      const current = lineScores.get(line) ?? {
        score: baseScore,
        evidence: new Set<string>(),
        evidenceScores: emptyDomEvidenceScores(),
      }
      current.score += score
      current.evidence.add(evidence)
      current.evidenceScores[category] += score
      lineScores.set(line, current)
    }

    if (hintMatch && payload.sourceLine && payload.sourceLine > 0) {
      addLineScore(Math.floor(payload.sourceLine), 300, 'sourceFile/sourceLine')
    }
    for (const signal of signals) {
      const lowerSignal = signal.value.toLowerCase()
      const parts = lowerSignal.split(/\s+/).filter((part) => part.length >= 3)
      const exactIndexes = lowerLines
        .map((line, index) => {
          if (!line.includes(lowerSignal)) return -1
          if (signal.matcher && !signal.matcher(line)) return -1
          return index
        })
        .filter((index) => index >= 0)
        .slice(0, signal.category === 'other' ? 3 : 8)
      const indexes = exactIndexes.length
        ? exactIndexes
        : lowerLines
          .map((line, index) => {
            const matchesParts = parts.some((part) => line.includes(part))
            const matchesCustomMatcher = signal.matcher?.(line) ?? false
            return matchesParts || matchesCustomMatcher ? index : -1
          })
          .filter((index) => index >= 0)
          .slice(0, signal.category === 'other' ? 2 : 5)
      for (const index of indexes) {
        const candidateIndex = nearestDomTagStartIndex(lines, index, signal.tag)
        const line = candidateIndex + 1
        const tagBonus = signal.tag && candidateIndex !== index ? 1.15
          : signal.tag && new RegExp(`<${signal.tag}(?:\\s|>|/)`, 'i').test(lines[index]) ? 1.25
            : 1
        const exactBonus = exactIndexes.includes(index) ? 1 : 0.7
        const matchScore = Math.round(signal.weight * tagBonus * exactBonus)
        addLineScore(line, matchScore, `${signal.category}:${signal.value}`, signal.category)
      }
    }

    if (!lineScores.size && (hintMatch || componentMatch)) {
      addLineScore(1, baseScore, hintMatch ? 'sourceFile' : 'componentName')
    }
    for (const [rawLine, result] of [...lineScores.entries()]
      .sort((left, right) => compareDomSourceCandidates(
        { filePath, line: left[0], snippet: '', ...left[1], evidence: [...left[1].evidence] },
        { filePath, line: right[0], snippet: '', ...right[1], evidence: [...right[1].evidence] },
      ))
      .slice(0, 8)) {
      const line = Math.min(Math.max(rawLine, 1), Math.max(lines.length, 1))
      candidates.push({
        filePath,
        line,
        score: result.score,
        evidenceScores: result.evidenceScores,
        evidence: [...result.evidence].slice(0, 8),
        snippet: candidateSnippet(lines, line),
      })
    }
  }

  for (let index = 0; index < sourceFiles.length; index += 40) {
    await Promise.all(sourceFiles.slice(index, index + 40).map(inspectFile))
  }

  return candidates
    .sort(compareDomSourceCandidates)
    .slice(0, DOM_SOURCE_MAX_CANDIDATES)
}

function parseDomSourceModelResult(text: string) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const match = cleaned.match(/\{[\s\S]*\}/)
  if (!match) throw new Error('AI 未返回可识别的源码位置')
  const parsed = JSON.parse(match[0]) as Partial<AgentLocateBrowserDomResult>
  if (!parsed.filePath || !Number.isFinite(Number(parsed.line))) {
    throw new Error('AI 未找到对应源码位置')
  }
  return parsed
}

async function locateDomSourceWithModel(model: ModelProfile, payload: AgentLocateBrowserDomPayload, candidates: DomSourceCandidate[]) {
  const system = [
    'You locate the source code that rendered a browser DOM element.',
    'The provided candidates are authoritative. Choose exactly one candidate location and return its filePath and exact line without changing either value.',
    'Never invent a file path, line number, or source location that is not present in the candidates.',
    'Evaluate evidence in this strict priority order: (1) attributes.class, (2) all other attributes, (3) outerHTML, (4) componentName, and (5) all other provided fields.',
    'Treat attributes.class as the strongest evidence. Match the complete class value and individual class tokens, including DOM class to React className equivalence.',
    'For all other attributes, compare both attribute names and values, including framework equivalents such as HTML attributes mapped to JSX props.',
    'Use selector only as auxiliary context for interpreting the attributes and identifying the element tag; selector text must never outrank an attributes.class or other-attribute match.',
    'Use a lower-priority signal only when the higher-priority signal is missing, insufficient, ambiguous, or clearly contradicted. Lower-priority evidence may break a tie but must not override a clear higher-priority match.',
    'Prefer the candidate whose line and snippet identify the most specific template, JSX, Vue, Svelte, Astro, or HTML element. Do not choose a component declaration, function declaration, map callback, or parent container when a more specific element candidate is available.',
    'Return only JSON: {"filePath":"relative/path","line":number,"confidence":0-1,"reason":"short reason"}.',
  ].join(' ')
  const prompt = JSON.stringify({
    page: { url: payload.pageUrl, title: payload.pageTitle },
    dom: {
      tag: payload.tag,
      selector: payload.selector,
      text: payload.text?.slice(0, 1200),
      outerHTML: payload.outerHTML?.slice(0, 5000),
      componentName: payload.componentName,
      sourceFile: payload.sourceFile,
      sourceLine: payload.sourceLine,
      frameworkHints: payload.frameworkHints,
      attributes: payload.attributes,
      ancestors: payload.ancestorPath?.slice(0, 6),
    },
    candidates,
  })

  if (model.protocol === 'anthropic') {
    const res = await agentFetch(buildAnthropicMessagesUrl(model.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: model.modelId,
        max_tokens: 400,
        ...modelRequestParams(model),
        system,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
      }),
    })
    if (!res.ok) throw new Error(`源码定位请求失败：${httpStatusLabel(res)}`)
    const body = await res.json() as { content?: Array<{ text?: string }> }
    return parseDomSourceModelResult(body.content?.map((item) => item.text ?? '').join('\n') ?? '')
  }

  const res = await agentFetch(buildOpenAIChatUrl(model.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: JSON.stringify({
      model: model.modelId,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      ...modelRequestParams(model),
      max_tokens: 400,
      stream: false,
    }),
  })
  if (!res.ok) throw new Error(`源码定位请求失败：${httpStatusLabel(res)}`)
  const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  return parseDomSourceModelResult(body.choices?.[0]?.message?.content ?? '')
}

async function assertHasGitChanges(cwd: string) {
  const status = await git.gitStatusPorcelain(cwd)
  assertCommandSucceeded('git status', status)
  if (!status.stdout.trim()) throw new Error(AgentErrors.NO_GIT_CHANGES)
}

async function assertGitRepository(rootPath: string) {
  if (!await git.isGitRepository(rootPath)) throw new Error('当前项目不是 Git 仓库')
}

async function generateBranchSegmentWithModel(model: ModelProfile, title: string) {
  const system = [
    'You generate concise git branch name slugs for software requirements.',
    'Return only one short branch slug, without prefix, markdown, quotes, explanations, or code fences.',
    'Use lowercase English words and hyphens when possible.',
    'Keep it under 56 characters.',
  ].join(' ')
  const prompt = `Requirement name: ${title.slice(0, 200)}\nGenerate a target branch slug.`

  if (model.protocol === 'anthropic') {
    const requestBody = {
      model: model.modelId,
      max_tokens: 80,
      ...modelRequestParams(model),
      system,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }
    const res = await agentFetch(buildAnthropicMessagesUrl(model.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(requestBody),
    })
    if (!res.ok) throw new Error(httpStatusLabel(res))
    const body = await res.json() as { content?: Array<{ text?: string }> }
    return sanitizeBranchSegment(body.content?.map((item) => item.text ?? '').join('\n') ?? title)
  }

  const requestBody = {
    model: model.modelId,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    ...modelRequestParams(model),
    stream: false,
  }
  const res = await agentFetch(buildOpenAIChatUrl(model.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: JSON.stringify(requestBody),
  })
  if (!res.ok) throw new Error(httpStatusLabel(res))
  const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  return sanitizeBranchSegment(body.choices?.[0]?.message?.content ?? title)
}

async function generateCommitTextWithModel(model: ModelProfile, prompt: string) {
  const system = [
    'You write concise Git commit messages.',
    'Return exactly one Conventional Commits style commit subject line.',
    'Do not include markdown, quotes, explanations, bullets, or code fences.',
    'Use English unless the diff strongly indicates another language is required.',
  ].join(' ')

  if (model.protocol === 'anthropic') {
    const requestBody = {
      model: model.modelId,
      max_tokens: 120,
      ...modelRequestParams(model),
      system,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }
    const res = await agentFetch(buildAnthropicMessagesUrl(model.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(requestBody),
    })
    if (!res.ok) throw new Error(httpStatusLabel(res))
    const body = await res.json() as { content?: Array<{ text?: string }> }
    return sanitizeCommitMessage(body.content?.map((item) => item.text ?? '').join('\n') ?? '')
  }

  const requestBody = {
    model: model.modelId,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    ...modelRequestParams(model),
    stream: false,
  }
  const res = await agentFetch(buildOpenAIChatUrl(model.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`,
    },
    body: JSON.stringify(requestBody),
  })
  if (!res.ok) throw new Error(httpStatusLabel(res))
  const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  return sanitizeCommitMessage(body.choices?.[0]?.message?.content ?? '')
}

const TECHNICAL_DOC_GENERATE_TIMEOUT_MS = 300_000
/** 会话记录喂给模型的字符上限：超长会话保留「开头的提问 + 最近的过程」，中间省略。 */
const TECHNICAL_DOC_TRANSCRIPT_MAX_CHARS = 48_000
const TECHNICAL_DOC_MESSAGE_MAX_CHARS = 4_000
const TECHNICAL_DOC_TOOL_OUTPUT_MAX_CHARS = 600

function truncateTechnicalDocText(text: string, max: number) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[内容过长，已截断，原文共 ${text.length} 字符]`
}

/**
 * 把「沉淀技术文档」传入的 id 解析成一份可用的会话视图。
 *
 * 两个入口都会走到这里：
 *  - 主会话入口传主会话 id → 直接就是磁盘上的那条会话；
 *  - 子会话入口传子会话 id → 按子会话表的主键直接查那一条，再回到它的所属主会话。
 *
 * 子会话在磁盘上是 `agent_child_sessions` 表里的独立行（主会话行不冗余存子会话正文），
 * 因此命中子会话时返回「所属主会话 + 该子会话的 messages」：
 * 项目、模型等归属信息仍取主会话，被沉淀的正文取子会话。
 * 子会话表没有 project 列，但按主键查不经过项目维度，归档会话里的子会话同样能沉淀。
 */
function resolveTechnicalDocSession(sessionId: string): {
  session: AgentSession
  messages: ChatMessage[]
  sourceId: string
  title: string
} | null {
  const direct = loadSession(sessionId)
  if (direct) {
    return {
      session: direct,
      messages: direct.messages ?? [],
      sourceId: direct.id,
      title: direct.title,
    }
  }

  const child = loadChildSession(sessionId)
  if (!child) return null
  const parent = loadSession(child.sessionId)
  if (!parent) return null
  return {
    session: parent,
    messages: child.childSession.messages ?? [],
    sourceId: child.childSession.id,
    title: child.childSession.title,
  }
}

/**
 * 把一次会话压成「可喂给模型的纯文本记录」。
 *
 * 与 formatConversationDocument（渲染层「复制当前会话」）的区别：
 * 这里面向模型而非人，需要把工具调用 / 文件改动也带进去（技术文档的证据链在这里），
 * 同时必须限制总长度，避免一个跑了很久的会话把上下文窗口撑爆。
 * 截断策略：先留第一条用户提问（会话主题），再从最新往前补，中间省略。
 */
function buildSessionTranscript(session: AgentSession, projectName: string, projectRoot: string) {
  const header = [
    `会话标题：${session.title || '未命名会话'}`,
    projectName ? `所属项目：${projectName}` : '',
    projectRoot ? `项目路径：${projectRoot}` : '',
    `导出时间：${now()}`,
    `消息条数：${session.messages.length}`,
  ].filter(Boolean)

  const renderMessage = (message: ChatMessage, index: number) => {
    const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : message.role
    const lines = [`## ${index + 1}. ${role}`]
    const content = message.content?.trim()
    lines.push(content ? truncateTechnicalDocText(content, TECHNICAL_DOC_MESSAGE_MAX_CHARS) : '（无文本内容）')
    if (message.attachments?.length) {
      lines.push(`附件：${message.attachments.map((item) => item.name).join('、')}`)
    }
    for (const run of message.toolRuns ?? []) {
      lines.push(`工具调用 ${run.name}：`)
      if (run.input?.trim()) lines.push(truncateTechnicalDocText(run.input.trim(), TECHNICAL_DOC_TOOL_OUTPUT_MAX_CHARS))
      if (run.output?.trim()) lines.push(truncateTechnicalDocText(run.output.trim(), TECHNICAL_DOC_TOOL_OUTPUT_MAX_CHARS))
    }
    for (const change of message.fileChanges ?? []) {
      lines.push(`文件改动：${change.filePath}`)
    }
    return lines.join('\n')
  }

  const messages = session.messages ?? []
  if (!messages.length) return [...header, '', '（该会话暂无消息）'].join('\n')

  const first = renderMessage(messages[0], 0)
  const tail: string[] = []
  let budget = TECHNICAL_DOC_TRANSCRIPT_MAX_CHARS - first.length

  for (let index = messages.length - 1; index >= 1; index -= 1) {
    const rendered = renderMessage(messages[index], index)
    if (rendered.length > budget) break
    budget -= rendered.length
    tail.unshift(rendered)
  }

  const omitted = messages.length - 1 - tail.length
  return [
    ...header,
    '',
    first,
    omitted > 0 ? `\n（中间省略 ${omitted} 条较早消息）\n` : '',
    ...tail,
  ].filter((part) => part !== '').join('\n\n')
}

function buildTechnicalDocPrompt(session: AgentSession, projectName: string, projectRoot: string) {
  return [
    '以下是一次 AI 编程会话的完整记录（含工具调用与文件改动）。请把它总结成一篇可长期沉淀的 Markdown 技术文档。',
    '',
    '要求：',
    '1. 文档面向未来的读者（包括不熟悉这次会话的同事），能独立读懂：先讲清背景与目标，再讲做法与结论。',
    '2. 只沉淀有复用价值的内容：需求背景、技术方案与关键决策、涉及的文件与改动、踩坑与解决过程、验证方式、后续待办。',
    '3. 用 Markdown 组织：二级 / 三级标题、有序或无序列表、必要时用代码块或表格；不要输出寒暄、不要出现"根据会话记录"之类的元叙述。',
    '4. 不要编造会话中没有的事实；信息缺失时用"待补充"标注，不要臆测。',
    '5. 不要照抄整段会话对话，要提炼成结论性的技术描述。',
    '',
    '输出格式（严格按此格式，不要额外解释、不要用代码块包裹整个文档）：',
    '<doc-title>文档标题（一句话，不带"技术文档"等空泛后缀，不带引号）</doc-title>',
    '<doc-content>',
    'Markdown 正文（不要重复标题本身，正文从概述开始）',
    '</doc-content>',
    '',
    '会话记录：',
    buildSessionTranscript(session, projectName, projectRoot),
  ].join('\n')
}

/** 从模型输出里取出「标题 + 正文」；模型没按格式返回时退化为「整段当正文 + 兜底标题」。 */
function parseTechnicalDocDraft(text: string, fallbackTitle: string) {
  const cleaned = text
    .trim()
    .replace(/^```(?:markdown|md)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim()

  const titleMatch = cleaned.match(/<doc-title>([\s\S]*?)<\/doc-title>/i)
  const contentMatch = cleaned.match(/<doc-content>([\s\S]*?)<\/doc-content>/i)

  const rawTitle = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
  const rawContent = contentMatch?.[1]?.trim() ?? cleaned

  const title = rawTitle
    .replace(/^['"“”#\s]+|['"“”\s]+$/g, '')
    .slice(0, 60)
    .trim()

  return {
    title: title || fallbackTitle,
    content: rawContent.trim(),
  }
}

/* ------------------------------------------------------------ 追问建议推断 */

/**
 * 「追问建议」（豆包式推断按钮）的实现。
 *
 * ── 为什么做成回合结束后的**独立旁路调用** ──────────────────────────────────
 * 最直觉的做法是让主模型在正文末尾顺手吐出建议，但那样有两个硬伤：
 *  1. 建议会进入正文流式输出，用户会看着它一段段冒出来，读起来像「回答还没完」；
 *  2. 一旦模型把建议写进正文，这条回答的正文就被污染了（复制、导出都会带上）。
 * 放在回合之后单独调一次，回答本身保持干净，按钮也才可能「晚一拍出现」而不突兀。
 *
 * ── 为什么只喂「这一问一答」────────────────────────────────────────────────
 * 追问要贴着**刚才这条回答**给下一步。把整段会话喂进去，模型很容易跑成
 * 「把回答再总结一遍」或「回到会话开头那个大目标」，按钮点下去等于重问。
 * 因此上下文只给最近一次提问 + 本条回答（各自截断），足够定位话题又不至于发散。
 *
 * ── 失败必须静默 ───────────────────────────────────────────────────────────
 * 这是纯增强：模型超时 / 网关 5xx / 返回了没法解析的东西，都只意味着「这次没有按钮」。
 * 任何错误都不该冒到界面上，否则用户会看到一条莫名其妙的报错横在一条**正常完成**的回答下面。
 */

/** 推断超时：这是一次短请求（几十字输出），20s 还没回来说明网关有问题，直接放弃。 */
const FOLLOW_UP_SUGGEST_TIMEOUT_MS = 20_000
/** 回答正文喂给模型的字符上限：追问只需要话题与结论，正文超长时保留开头（问题定性）+ 结尾（结论）。 */
const FOLLOW_UP_ANSWER_MAX_CHARS = 6_000
const FOLLOW_UP_QUESTION_MAX_CHARS = 1_200
/** 建议条数：与 UI 的展示上限一致（一列三条，再多就成清单了）。 */
const FOLLOW_UP_MAX_COUNT = 3
/** 单条建议的字符上限：按钮是一行短句，超出即截断。 */
const FOLLOW_UP_MAX_CHARS = 48

function truncateFollowUpAnswer(text: string) {
  const trimmed = text.trim()
  if (trimmed.length <= FOLLOW_UP_ANSWER_MAX_CHARS) return trimmed
  const head = trimmed.slice(0, Math.floor(FOLLOW_UP_ANSWER_MAX_CHARS * 0.45))
  const tail = trimmed.slice(-Math.floor(FOLLOW_UP_ANSWER_MAX_CHARS * 0.5))
  return `${head}\n\n…[中间省略 ${trimmed.length - head.length - tail.length} 字符]…\n\n${tail}`
}

function buildFollowUpSuggestPrompt(request: AgentFollowUpSuggestRequest) {
  const english = request.locale === 'en'
  const system = english
    ? [
      'You propose the next questions a user would most likely want to ask, given one finished question-answer turn.',
      'Each suggestion must be a complete, self-contained sentence the user could send as-is.',
      'They must be genuinely different next steps, not rephrasings of the same question, and not a summary of the answer.',
      'Keep each under 30 words, written in English, no numbering, no quotation marks, no trailing explanation.',
      'Return only a JSON array of strings, e.g. ["...","...","..."]. Return [] when nothing is worth asking.',
    ].join(' ')
    : [
      '你负责推测：在一次「用户提问 + 助手回答」之后，用户最可能接着追问什么。',
      '每条建议都必须是一句可以**原样发出**的完整问题或指令，用户点一下就等于自己打了这句话。',
      '三条建议要指向不同的下一步（例如：补一个具体细节 / 换个场景复用 / 排查其中某个风险），不要互相换说法，也不要把回答再总结一遍。',
      '每条控制在 30 个字以内，中文，不要序号、不要引号、不要任何解释性前缀。',
      '只返回一个 JSON 字符串数组，例如 ["…","…","…"]；如果确实没有值得追问的方向就返回 []。',
    ].join(' ')

  const prompt = english
    ? [
      `User question:\n${request.question.slice(0, FOLLOW_UP_QUESTION_MAX_CHARS)}`,
      '',
      `Assistant answer:\n${truncateFollowUpAnswer(request.answer)}`,
      '',
      'Now return the JSON array of follow-up suggestions.',
    ].join('\n')
    : [
      `用户提问：\n${request.question.slice(0, FOLLOW_UP_QUESTION_MAX_CHARS)}`,
      '',
      `助手回答：\n${truncateFollowUpAnswer(request.answer)}`,
      '',
      '现在返回追问建议的 JSON 数组。',
    ].join('\n')

  return { system, prompt }
}

/**
 * 从模型输出里取出建议数组。
 *
 * 模型表达「没有建议」的方式很多（`[]`、空串、"无"、带一段解释再说没有），
 * 一律当成空数组而不是错误 —— 这个功能的失败态就应该是「安静地不显示」。
 */
function parseFollowUpSuggestions(text: string): string[] {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  if (!cleaned) return []

  let parsed: unknown
  const arrayMatch = cleaned.match(/\[[\s\S]*\]/)
  try {
    parsed = JSON.parse(arrayMatch ? arrayMatch[0] : cleaned) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const seen = new Set<string>()
  const suggestions: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') continue
    // 模型常把序号 / 引号 / 前缀带进来，这里统一剥掉：按钮上不该出现「1. 」。
    const text2 = item
      .replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '')
      .replace(/^['"“”「」]+|['"“”「」]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, FOLLOW_UP_MAX_CHARS)
    if (!text2) continue
    if (seen.has(text2)) continue
    seen.add(text2)
    suggestions.push(text2)
    if (suggestions.length >= FOLLOW_UP_MAX_COUNT) break
  }
  return suggestions
}

async function generateFollowUpSuggestionsWithModel(
  model: ModelProfile,
  request: AgentFollowUpSuggestRequest,
  signal?: AbortSignal,
): Promise<string[]> {
  const { system, prompt } = buildFollowUpSuggestPrompt(request)
  const label = model.protocol === 'anthropic' ? 'anthropic' : 'openai'
  const requestId = createModelLogRequestId()
  const commonLogContext = {
    requestId,
    sessionId: request.sessionId,
    userQuestion: `追问建议：${request.question.slice(0, 60)}`,
    callType: 'follow_up_suggest',
  }

  if (model.protocol === 'anthropic') {
    const url = buildAnthropicMessagesUrl(model.baseUrl)
    const requestBody = {
      model: model.modelId,
      max_tokens: 400,
      ...modelRequestParams(model),
      system,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }
    logModelRequest(label, {
      url,
      protocol: model.protocol,
      modelId: model.modelId,
      iteration: 1,
      ...commonLogContext,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: requestBody,
    })
    const res = await agentFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': model.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(requestBody),
      signal,
    })
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '')
      logModelResponse(label, {
        iteration: 1,
        ...commonLogContext,
        status: res.status,
        body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
      })
      throw new Error(errorBody || httpStatusLabel(res))
    }
    const body = await res.json() as { content?: Array<{ text?: string }> }
    const text = body.content?.map((item) => item.text ?? '').join('\n') ?? ''
    logModelResponse(label, {
      iteration: 1,
      ...commonLogContext,
      status: res.status,
      body: { finishReason: 'stop', content: text || null },
    })
    return parseFollowUpSuggestions(text)
  }

  const url = buildOpenAIChatUrl(model.baseUrl)
  const requestBody = {
    model: model.modelId,
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    ...modelRequestParams(model),
    max_tokens: 400,
    stream: false,
  }
  logModelRequest(label, {
    url,
    protocol: model.protocol,
    modelId: model.modelId,
    iteration: 1,
    ...commonLogContext,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: requestBody,
  })
  const res = await agentFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: JSON.stringify(requestBody),
    signal,
  })
  if (!res.ok) {
    const errorBody = await res.text().catch(() => '')
    logModelResponse(label, {
      iteration: 1,
      ...commonLogContext,
      status: res.status,
      body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
    })
    throw new Error(errorBody || httpStatusLabel(res))
  }
  const body = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  const text = body.choices?.[0]?.message?.content ?? ''
  logModelResponse(label, {
    iteration: 1,
    ...commonLogContext,
    status: res.status,
    body: { finishReason: 'stop', content: text || null },
  })
  return parseFollowUpSuggestions(text)
}

/**
 * 把建议写回**磁盘上的**那条助手消息。
 *
 * ── 为什么按「回答正文」而不是按消息 id 定位 ──────────────────────────────
 * 渲染层在这一轮结束时手上只有「刚收到的助手消息」，但主会话 / 侧栏子会话 /
 * 多需求子会话三个入口拿到它的方式都不一样，而 id 只有一个共同来源：
 * 都是主进程自己 `makeMessage` 出来的。然而并行需求与侧栏子会话在保存时会
 * 用磁盘最新数据整体覆盖（见 saveChildSessionPreservingLatestSession），
 * 这条消息可能已经被用户删除或编辑重发。
 * 因此这里重新从磁盘读一遍，按「最后一条助手消息」定位：它是本轮产物的唯一稳定锚点，
 * 找不到（用户已删消息 / 已重发）就安静放弃 —— 建议本来就不该出现在一条不存在的回答下。
 */
function attachFollowUpSuggestions(request: AgentFollowUpSuggestRequest, suggestions: string[]) {
  if (!suggestions.length) return

  const applyTo = (messages: ChatMessage[], save: (next: ChatMessage[]) => void) => {
    const index = (() => {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'assistant') return i
      }
      return -1
    })()
    if (index < 0) return
    const target = messages[index]
    /*
     * 只往「这一轮的回答」上挂：若磁盘上最后一条助手消息的正文与请求里的答案明显不一致，
     * 说明回合结束后用户又发了一轮（或编辑重发过）。这时挂上去会出现在一条
     * 上下文完全不同的回答下面，点下去等于把旧话题翻出来 —— 宁可不挂。
     */
    if (!target.content?.trim()) return
    if (target.content.trim().slice(0, 200) !== request.answer.trim().slice(0, 200)) return
    if (target.followUps?.length) return
    messages[index] = { ...target, followUps: suggestions }
    save(messages)
  }

  const parallel = request.parallelRequirement
  if (parallel) {
    const data = getParallelRequirements(parallel.projectId)
    for (const group of data.groups) {
      const item = group.items.find((entry) => entry.id === parallel.requirementId)
      if (!item?.parallelChildSession) continue
      const childSession = item.parallelChildSession
      applyTo(childSession.messages, (next) => {
        childSession.messages = next
        childSession.updatedAt = now()
        item.parallelChildSession = childSession
        item.updatedAt = childSession.updatedAt
        group.updatedAt = childSession.updatedAt
        saveParallelRequirements(parallel.projectId, data)
      })
      return
    }
    return
  }

  if (request.childSessionId) {
    const loaded = loadChildSession(request.childSessionId)
    const parent = loaded ? loadSession(loaded.sessionId) : null
    if (!loaded || !parent) return
    const childSession = loaded.childSession
    applyTo(childSession.messages, (next) => {
      childSession.messages = next
      childSession.updatedAt = now()
      saveChildSessionPreservingLatestSession(parent, childSession.id, childSession)
    })
    return
  }

  const session = loadSession(request.sessionId)
  if (!session) return
  applyTo(session.messages, (next) => {
    session.messages = next
    saveMainSessionPreservingLatestChildren(session)
  })
}


/**
 * 技术文档沉淀的模型调用：沿用代码审查的流式读取（长文本非流式容易被网关读超时掐断），
 * 但不需要向界面推流式进度——渲染层只关心最终结果。
 */
async function generateTechnicalDocTextWithModel(
  model: ModelProfile,
  prompt: string,
  logContext?: { sessionId?: string; userQuestion?: string },
): Promise<string> {
  const system = [
    'You are a senior engineer who writes durable internal technical documentation.',
    'Summarize the given AI coding session into one standalone Markdown document that a future teammate can understand without reading the session.',
    'Only include facts supported by the session record. Never invent APIs, files, or outcomes.',
    'Follow the required <doc-title> / <doc-content> output format exactly.',
  ].join(' ')
  const iteration = 1
  const label = model.protocol === 'anthropic' ? 'anthropic' : 'openai'
  const requestId = createModelLogRequestId()
  const commonLogContext = {
    requestId,
    sessionId: logContext?.sessionId,
    userQuestion: logContext?.userQuestion,
    callType: 'technical_doc',
  }

  if (model.protocol === 'anthropic') {
    const url = buildAnthropicMessagesUrl(model.baseUrl)
    const requestBody = {
      model: model.modelId,
      max_tokens: 8_000,
      ...modelRequestParams(model),
      system,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
    }
    logModelRequest(label, {
      url,
      protocol: model.protocol,
      modelId: model.modelId,
      iteration,
      ...commonLogContext,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: requestBody,
    })

    let responseLogged = false
    let markdown = ''
    let reasoning = ''
    try {
      const res = await agentFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': model.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(requestBody),
      })
      if (!res.ok) {
        const errorBody = await res.text().catch(() => '')
        logModelResponse(label, {
          iteration,
          ...commonLogContext,
          status: res.status,
          body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
        })
        responseLogged = true
        throw new Error(`技术文档模型请求失败：${errorBody || httpStatusLabel(res)}`)
      }
      if (!res.body) throw new Error('技术文档模型未返回流式内容')

      for await (const { event, data } of readAnthropicSseEvents(res.body)) {
        if (event !== 'content_block_delta') continue
        const delta = data.delta as { type?: string; thinking?: string; text?: string } | undefined
        if (delta?.type === 'thinking_delta' && delta.thinking) reasoning += delta.thinking
        else if (delta?.type === 'text_delta' && delta.text) markdown += delta.text
      }
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: res.status,
        body: {
          finishReason: markdown.trim() ? 'stop' : 'empty',
          content: markdown || null,
          reasoning: reasoning || null,
          responseMode: 'stream',
        },
      })
      return markdown.trim()
    } catch (error) {
      if (!responseLogged) {
        logModelResponse(label, {
          iteration,
          ...commonLogContext,
          status: 0,
          body: { finishReason: 'error', content: markdown || null, error: errorText(error) },
        })
      }
      throw error
    }
  }

  const url = buildOpenAIChatUrl(model.baseUrl)
  const requestBody = {
    model: model.modelId,
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    ...modelRequestParams(model),
    max_tokens: 8_000,
    stream: true,
  }
  logModelRequest(label, {
    url,
    protocol: model.protocol,
    modelId: model.modelId,
    iteration,
    ...commonLogContext,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: requestBody,
  })

  let responseLogged = false
  let markdown = ''
  let reasoning = ''
  try {
    const res = await agentFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
      body: JSON.stringify(requestBody),
    })
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '')
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: res.status,
        body: { finishReason: 'error', error: errorBody || httpStatusLabel(res) },
      })
      responseLogged = true
      throw new Error(`技术文档模型请求失败：${errorBody || httpStatusLabel(res)}`)
    }
    if (!res.body) throw new Error('技术文档模型未返回流式内容')

    for await (const payload of readSseJsonPayloads(res.body)) {
      const delta = (payload.choices as Array<{ delta?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
      } }> | undefined)?.[0]?.delta
      if (!delta) continue
      const reasoningDelta = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : ''
      if (reasoningDelta) reasoning += reasoningDelta
      if (typeof delta.content === 'string' && delta.content) markdown += delta.content
    }
    logModelResponse(label, {
      iteration,
      ...commonLogContext,
      status: res.status,
      body: {
        finishReason: markdown.trim() ? 'stop' : 'empty',
        content: markdown || null,
        reasoning: reasoning || null,
        responseMode: 'stream',
      },
    })
    return markdown.trim()
  } catch (error) {
    if (!responseLogged) {
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: 0,
        body: { finishReason: 'error', content: markdown || null, error: errorText(error) },
      })
    }
    throw error
  }
}

function compactGitSummaryForCommitMessage(gitSummary: string) {
  const trimmed = gitSummary.trim()
  if (trimmed.length <= GIT_COMMIT_SUMMARY_MAX_CHARS) return trimmed

  const statusPart = trimmed.split('--- staged diff stat ---')[0]?.trim() || ''
  const head = trimmed.slice(0, Math.floor(GIT_COMMIT_SUMMARY_MAX_CHARS * 0.68))
  const tail = trimmed.slice(-Math.floor(GIT_COMMIT_SUMMARY_MAX_CHARS * 0.22))
  return [
    statusPart,
    '',
    '[Git summary truncated to keep commit-message generation fast.]',
    head,
    '',
    '[... omitted large diff content ...]',
    '',
    tail,
  ].filter(Boolean).join('\n')
}

type AgentCodeReviewLocale = 'zh-CN' | 'en'

function codeReviewMessage(locale: AgentCodeReviewLocale, chinese: string, english: string) {
  return locale === 'en' ? english : chinese
}

function buildCodeReviewPrompt(
  preview: AgentCodeReviewPreview,
  rules: string,
  graphContext: string,
  locale: AgentCodeReviewLocale,
  diffSection?: string,
  chunkMeta?: {
    index: number
    total: number
    bytes: number
    totalBytes: number
  },
) {
  const isEnglish = locale === 'en'
  const diffText = diffSection ?? preview.diff
  const graphContextText = graphContext.trim()
    ? codeReviewMessage(
        locale,
        '代码图谱影响分析上下文（已截断）：',
        'Code graph impact-analysis context (truncated):',
      ) + '\n' + graphContext.trim().slice(0, CODE_REVIEW_GRAPH_CONTEXT_MAX_CHARS)
    : codeReviewMessage(locale, '未返回额外图谱上下文，请基于当前仓库图谱和 Git 变更继续分析。', 'No additional graph context was returned. Continue from the repository graph and Git changes.')
  const diffLabel = chunkMeta && chunkMeta.total > 1
    ? codeReviewMessage(
        locale,
        `源分支相对目标分支的 unified diff（第 ${chunkMeta.index + 1} / ${chunkMeta.total} 批，约 ${Math.round(chunkMeta.bytes / 1024)} KB / ${Math.round(chunkMeta.totalBytes / 1024)} KB）：`,
        `Unified diff from source relative to target (chunk ${chunkMeta.index + 1}/${chunkMeta.total}, ~${Math.round(chunkMeta.bytes / 1024)} KB / ${Math.round(chunkMeta.totalBytes / 1024)} KB):`,
      )
    : codeReviewMessage(
        locale,
        '源分支相对目标分支的完整 unified diff：',
        'Complete unified diff from the source branch relative to the target branch:',
      )
  return [
    codeReviewMessage(locale, '请严格按照用户提供的 CR 规则，对源分支相对目标分支的全部变更进行代码审查。', 'Follow the user-provided CR rules strictly and review all changes from the source branch relative to the target branch.'),
    codeReviewMessage(locale, '禁止只做语法或风格检查，必须分析逻辑正确性、影响范围、架构与可维护性。', 'Do not limit the review to syntax or style. Analyze logical correctness, impact radius, architecture, and maintainability.'),
    chunkMeta && chunkMeta.total > 1
      ? codeReviewMessage(
          locale,
          `本次变更较大，已按文件拆分为 ${chunkMeta.total} 批。本批只审查当前提供的 diff 子集，最终请在完整审查中对所有批次的结论做汇总。`,
          `The changes are large and split into ${chunkMeta.total} chunks. Review only the diff subset provided in this chunk; aggregate the conclusions across all chunks in the final review.`,
        )
      : codeReviewMessage(locale, '必须按照规则要求的输出格式返回 Markdown。', 'Return Markdown in exactly the output format required by the rules.'),
    '',
    codeReviewMessage(locale, 'CR 规则：', 'CR rules:'),
    rules.trim(),
    '',
    codeReviewMessage(locale, `源分支：${preview.sourceBranch}`, `Source branch: ${preview.sourceBranch}`),
    codeReviewMessage(locale, `目标分支：${preview.targetBranch}`, `Target branch: ${preview.targetBranch}`),
    codeReviewMessage(locale, '提交列表：', 'Commits:'),
    JSON.stringify(preview.commits),
    codeReviewMessage(locale, '变更文件列表：', 'Changed files:'),
    JSON.stringify(preview.changes.map((change) => change.path)),
    '',
    diffLabel,
    diffText || codeReviewMessage(locale, '（无文本 diff，可能包含二进制文件或没有变更）', '(No text diff; the changes may be binary or empty.)'),
    '',
    codeReviewMessage(locale, '代码图谱影响分析上下文：', 'Code graph impact-analysis context:'),
    graphContextText,
    '',
    isEnglish ? 'Write the final review in English.' : '请使用简体中文输出最终审查结论。',
  ].join('\n')
}

type CodeReviewProgressDelta = {
  kind: 'reasoning_delta' | 'text_delta'
  delta: string
}

/**
 * 把完整 CR diff 按文件拆成多个不超过阈值的小批次。
 * 客户端展示使用 preview.diff，模型侧则逐批喂给模型，避免一次超大体量请求导致服务端断连。
 * 若 diff 本身很小（不超阈值）则返回单批，走原有单次调用路径。
 */
function splitCodeReviewDiffChunks(preview: AgentCodeReviewPreview): Array<{
  diff: string
  meta: { index: number; total: number; bytes: number; totalBytes: number }
}> {
  const diff = preview.diff || ''
  const totalBytes = Buffer.byteLength(diff, 'utf8')

  // 优先按文件的 patch 拆分，保证每批是有限的几份文件，便于模型聚焦。
  const patches = preview.changes
    .map((change) => change.patch || '')
    .filter((patch) => patch.trim().length > 0)

  const chunks: string[] = []
  let current = ''
  let currentBytes = 0
  for (const patch of patches) {
    const patchBytes = Buffer.byteLength(patch, 'utf8')
    if (current && currentBytes + patchBytes > CODE_REVIEW_CHUNK_MAX_BYTES) {
      chunks.push(current)
      current = ''
      currentBytes = 0
    }
    current += (current ? '\n' : '') + patch
    currentBytes += patchBytes + (current ? 1 : 0)
  }
  if (current) chunks.push(current)

  // 若没有可用的文本 patch（例如全部二进制），回退为整段 diff。
  if (!chunks.length && diff) chunks.push(diff)

  // 兜底：若上述拆分产生了超过阈值的批次（例如单个 patch 本身极大），继续按字节硬切，
  // 保证任何批次都不超过阈值，避免单次请求超出模型上下文上限。
  const bounded: string[] = []
  for (const chunk of chunks) {
    const chunkBytes = Buffer.byteLength(chunk, 'utf8')
    if (chunkBytes <= CODE_REVIEW_CHUNK_MAX_BYTES) {
      bounded.push(chunk)
      continue
    }
    const blockSize = Math.floor(CODE_REVIEW_CHUNK_MAX_BYTES * 0.9)
    for (let offset = 0; offset < chunk.length; offset += blockSize) {
      bounded.push(chunk.slice(offset, offset + blockSize))
    }
  }

  return bounded.map((text, index) => ({
    diff: text,
    meta: {
      index,
      total: bounded.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      totalBytes,
    },
  }))
}

async function generateCodeReviewTextWithModel(
  model: ModelProfile,
  prompt: string,
  onProgress?: (event: CodeReviewProgressDelta) => void,
  logContext?: { sessionId?: string; userQuestion?: string },
  locale: AgentCodeReviewLocale = 'zh-CN',
  signal?: AbortSignal,
) {
  const system = [
    'You are a senior code review architect.',
    'Return only the final Markdown review, with no preamble or meta commentary.',
    'Use concrete evidence from the supplied branch diff and graph context.',
    'Do not claim an impact analysis that is not supported by the supplied data.',
  ].join(' ')
  const iteration = 1
  const label = model.protocol === 'anthropic' ? 'anthropic' : 'openai'
  const requestId = createModelLogRequestId()
  const commonLogContext = {
    requestId,
    sessionId: logContext?.sessionId,
    userQuestion: logContext?.userQuestion,
    callType: 'code_review',
  }

  if (model.protocol === 'anthropic') {
    const url = buildAnthropicMessagesUrl(model.baseUrl)
    const requestBody = {
      model: model.modelId,
      max_tokens: 12_000,
      ...modelRequestParams(model),
      system,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
    }
    logModelRequest(label, {
      url,
      protocol: model.protocol,
      modelId: model.modelId,
      iteration,
      ...commonLogContext,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': model.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: requestBody,
    })

    let responseLogged = false
    let markdown = ''
    let reasoning = ''
    try {
      const res = await agentFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': model.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(requestBody),
        signal,
      })
      if (!res.ok) {
        const errorBody = await res.text().catch(() => '')
        const reason = errorBody || httpStatusLabel(res)
        logModelResponse(label, {
          iteration,
          ...commonLogContext,
          status: res.status,
          body: { finishReason: 'error', error: reason },
        })
        responseLogged = true
        throw new Error(codeReviewMessage(locale, `代码审查模型请求失败：${reason}`, `Code review model request failed: ${reason}`))
      }
      if (!res.body) {
        logModelResponse(label, {
          iteration,
          ...commonLogContext,
          status: res.status,
          body: { finishReason: 'empty', error: codeReviewMessage(locale, '代码审查模型未返回流式内容', 'The code review model returned no streamed content') },
        })
        responseLogged = true
        throw new Error(codeReviewMessage(locale, '代码审查模型未返回流式内容', 'The code review model returned no streamed content'))
      }

      let rawChunkCount = 0
      for await (const { event, data } of readAnthropicSseEvents(res.body)) {
        rawChunkCount += 1
        if (event !== 'content_block_delta') continue
        const delta = data.delta as { type?: string; thinking?: string; text?: string } | undefined
        if (delta?.type === 'thinking_delta' && delta.thinking) {
          reasoning += delta.thinking
          onProgress?.({ kind: 'reasoning_delta', delta: delta.thinking })
        } else if (delta?.type === 'text_delta' && delta.text) {
          markdown += delta.text
          onProgress?.({ kind: 'text_delta', delta: delta.text })
        }
      }
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: res.status,
        body: {
          finishReason: markdown.trim() ? 'stop' : 'empty',
          content: markdown || null,
          reasoning: reasoning || null,
          responseMode: 'stream',
          rawChunkCount,
        },
      })
      responseLogged = true
      return markdown.trim()
    } catch (error) {
      if (!responseLogged) {
        logModelResponse(label, {
          iteration,
          ...commonLogContext,
          status: 0,
          body: {
            finishReason: 'error',
            content: markdown || null,
            reasoning: reasoning || null,
            error: errorText(error),
          },
        })
      }
      throw error
    }
  }

  const url = buildOpenAIChatUrl(model.baseUrl)
  const requestBody = {
    model: model.modelId,
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    ...modelRequestParams(model),
    max_tokens: 12_000,
    stream: true,
  }
  logModelRequest(label, {
    url,
    protocol: model.protocol,
    modelId: model.modelId,
    iteration,
    ...commonLogContext,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
    body: requestBody,
  })

  let responseLogged = false
  let markdown = ''
  let reasoning = ''
  try {
    const res = await agentFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${model.apiKey}` },
      body: JSON.stringify(requestBody),
      signal,
    })
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '')
      const reason = errorBody || httpStatusLabel(res)
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: res.status,
        body: { finishReason: 'error', error: reason },
      })
      responseLogged = true
      throw new Error(codeReviewMessage(locale, `代码审查模型请求失败：${reason}`, `Code review model request failed: ${reason}`))
    }
    if (!res.body) {
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: res.status,
        body: { finishReason: 'empty', error: codeReviewMessage(locale, '代码审查模型未返回流式内容', 'The code review model returned no streamed content') },
      })
      responseLogged = true
      throw new Error(codeReviewMessage(locale, '代码审查模型未返回流式内容', 'The code review model returned no streamed content'))
    }

    let rawChunkCount = 0
    for await (const payload of readSseJsonPayloads(res.body)) {
      rawChunkCount += 1
      const choice = (payload.choices as Array<{ delta?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
      } }> | undefined)?.[0]
      const delta = choice?.delta
      const reasoningDelta = typeof delta?.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta?.reasoning === 'string' ? delta.reasoning : ''
      if (reasoningDelta) {
        reasoning += reasoningDelta
        onProgress?.({ kind: 'reasoning_delta', delta: reasoningDelta })
      }
      if (typeof delta?.content === 'string' && delta.content) {
        markdown += delta.content
        onProgress?.({ kind: 'text_delta', delta: delta.content })
      }
    }
    logModelResponse(label, {
      iteration,
      ...commonLogContext,
      status: res.status,
      body: {
        finishReason: markdown.trim() ? 'stop' : 'empty',
        content: markdown || null,
        reasoning: reasoning || null,
        responseMode: 'stream',
        rawChunkCount,
      },
    })
    responseLogged = true
    return markdown.trim()
  } catch (error) {
    if (!responseLogged) {
      logModelResponse(label, {
        iteration,
        ...commonLogContext,
        status: 0,
        body: {
          finishReason: 'error',
          content: markdown || null,
          reasoning: reasoning || null,
          error: errorText(error),
        },
      })
    }
    throw error
  }
}

function emitCodeReviewProgress(
  runId: string,
  projectId: string,
  kind: 'status' | 'tool_started' | 'tool_finished' | 'reasoning_delta' | 'text_delta',
  detail: { message?: string; toolName?: string; delta?: string } = {},
) {
  const event = {
    runId,
    projectId,
    kind,
    timestamp: new Date().toISOString(),
    ...detail,
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('agent:code-review-progress', event)
  }
}

function buildCommitPrompt(gitSummary: string, options?: AgentGenerateGitCommitOptions) {
  const prefix = options?.prefix ?? 'auto'
  const language = options?.language ?? 'auto'
  const prefixInstruction = prefix === 'auto'
    ? 'Choose the most appropriate commit type automatically.'
    : `The commit subject must start with "${prefix}:".`
  const languageInstruction = language === 'zh-CN'
    ? 'Write the commit subject in Simplified Chinese, keeping the commit type prefix in English.'
    : language === 'en'
      ? 'Write the commit subject in English.'
      : 'Choose the language that best matches the project and changes.'

  return [
    'Summarize the following current Git workspace changes into one commit subject line.',
    'Prefer a type like feat, fix, refactor, style, chore, docs, test, build, perf, or ci.',
    'If there are UI-only changes, use style or feat depending on behavior impact.',
    prefixInstruction,
    languageInstruction,
    '',
    gitSummary,
  ].join('\n')
}

function buildGitBranchTree(branches: string[]): GitTreeBranchNode[] {
  const roots: GitTreeBranchNode[] = []
  for (const branch of branches.filter(Boolean).sort((a, b) => a.localeCompare(b))) {
    let level = roots
    for (const part of branch.split('/').filter(Boolean)) {
      let node = level.find((item) => item.name === part)
      if (!node) {
        node = { name: part, children: [] }
        level.push(node)
      }
      level = node.children
    }
  }
  return roots
}

function takeGitTreeCommitPageRows(commits: GitTreeCommit[], limit: number) {
  const pageRows: GitTreeCommit[] = []
  let realCommitCount = 0

  for (const commit of commits) {
    if (!commit.isGraphLine) realCommitCount += 1
    if (realCommitCount > limit) break
    pageRows.push(commit)
  }

  return pageRows
}

function parseGitTreeStatus(output: string): GitTreeStatusItem[] {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => ({ status: line.slice(0, 2).trim() || line.slice(0, 1), path: line.slice(3).trim() }))
}

function parseGitTreeStashLine(line: string): GitTreeStashItem | null {
  const parts = line.split('\x1f')
  const ref = (parts[0] ?? '').trim()
  if (!ref) return null
  const subject = (parts[1] ?? '').trim()
  const index = Number(ref.match(/^stash@\{(\d+)\}$/)?.[1] ?? 0)
  const branchMatch = subject.match(/^WIP on ([^:]+):\s*(.*)$/) ?? subject.match(/^On ([^:]+):\s*(.*)$/)
  const branch = branchMatch?.[1]?.trim() || ''
  const message = branchMatch?.[2]?.trim() || subject
  return { ref, index, branch, message, subject }
}

function parseGitTreeStashList(output: string): GitTreeStashItem[] {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map(parseGitTreeStashLine)
    .filter((item): item is GitTreeStashItem => Boolean(item))
}

function parseSingleGitTreeStash(ref: string, output: string): GitTreeStashItem | null {
  const subject = output.trim()
  if (!subject) return null
  return parseGitTreeStashLine(`${ref}\x1f${subject}`)
}

function functionGitTreeSafeStashRef(ref: string) {
  const normalized = ref.trim()
  if (!/^stash@\{\d+\}$/.test(normalized)) throw new Error('无效的贮藏引用')
  return normalized
}

function parseGitTreeWorkspaceStatus(output: string) {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const stagedStatus = line.slice(0, 1).trim()
      const worktreeStatus = line.slice(1, 2).trim()
      const status = line.slice(0, 2).trim() || stagedStatus || worktreeStatus || '?'
      const rawPath = line.slice(3).trim()
      const path = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()?.trim() || rawPath : rawPath
      return { path, status, stagedStatus, worktreeStatus, isBinary: false }
    })
}

async function loadGitTreeCommitFiles(rootPath: string, commit: GitTreeCommit) {
  if (!commit.hash) return []
  return git.getCommitFiles(rootPath, commit.hash)
}

/**
 * 批量拉取所有提交的文件变更列表。
 * 使用 `git log --raw --numstat` 一次拿到全部，避免逐个 commit 调用 git show。
 */
async function loadGitTreeAllCommitFiles(
  rootPath: string,
  commits: GitTreeCommit[],
): Promise<Record<string, GitTreeFileChange[]>> {
  if (!commits.length) return {}
  return git.getAllCommitFiles(rootPath, commits)
}

/**
 * 批量拉取每个提交第一个文件的 patch。
 * 使用 git log -p 只取每个提交的第一个文件的 diff，一次性完成。
 */
async function loadGitTreeAllCommitPatches(
  rootPath: string,
  commits: GitTreeCommit[],
  commitFilesMap: Record<string, GitTreeFileChange[]>,
): Promise<Record<string, { filePath: string; patch: string }>> {
  const result: Record<string, { filePath: string; patch: string }> = {}

  // 对每个提交，取第一个文件的 patch
  // 用 Promise.all 并行执行，但限制并发数
  const batchSize = 10
  for (let i = 0; i < commits.length; i += batchSize) {
    const batch = commits.slice(i, i + batchSize)
    await Promise.all(batch.map(async (commit) => {
      const files = commitFilesMap[commit.hash]
      if (!files?.length) return
      const firstFile = files[0].filePath
      try {
        const patch = await loadGitTreeFilePatch(rootPath, commit, firstFile)
        result[commit.hash] = { filePath: firstFile, patch }
      } catch {
        // 忽略单个提交的 patch 拉取失败
      }
    }))
  }

  return result
}

async function loadGitTreeFilePatch(
  rootPath: string,
  commit: GitTreeCommit,
  filePath: string,
  fileChange?: GitTreeFileChange,
) {
  const isAddedFile = fileChange?.status?.trim().toUpperCase().includes('A') || fileChange?.status === '??'
  const canDiffCurrentFile = !await git.isBinaryWorkspaceFile(rootPath, filePath).catch(() => false)
  let content = ''

  if (isAddedFile && canDiffCurrentFile) {
    content = await git.getCommitFileContent(rootPath, commit.hash, filePath)
    if (content.trim()) return content
  }

  const patch = await git.getCommitFilePatch(rootPath, commit.hash, filePath)
  if (patch.trim()) return patch
  return isAddedFile && canDiffCurrentFile ? content : patch
}

async function resolveGitTreeCommit(rootPath: string, commitHash: string) {
  return git.resolveCommit(rootPath, commitHash)
}

async function loadGitTreeCommitDetail(
  projectId: string,
  rootPath: string,
  commits: GitTreeCommit[],
  commitHash?: string,
  filePath?: string,
): Promise<GitTreeCommitDetail> {
  const requestedCommitHash = commitHash ?? ''
  const selectedHash = requestedCommitHash || commits[0]?.hash || ''
  const selectedCommit = commits.find((commit) => commit.hash === selectedHash || commit.shortHash === selectedHash) ?? null
  let selectedCommitFiles: GitTreeFileChange[] = []
  let selectedFilePatch = ''
  let selectedFilePath = ''

  if (selectedCommit?.hash) {
    selectedCommitFiles = await loadGitTreeCommitFiles(rootPath, selectedCommit)
    selectedFilePath = filePath && selectedCommitFiles.some((item) => item.filePath === filePath)
      ? filePath
      : selectedCommitFiles[0]?.filePath || ''
    if (selectedFilePath) {
      const selectedFileChange = selectedCommitFiles.find((item) => item.filePath === selectedFilePath)
      selectedFilePatch = await loadGitTreeFilePatch(rootPath, selectedCommit, selectedFilePath, selectedFileChange)
    }
    saveGitTreeSelectionState(projectId, selectedCommit.hash, selectedFilePath)
  }

  return {
    selectedCommit,
    selectedCommitFiles,
    selectedFilePatch,
    selectedFilePath,
  }
}

async function getGitTreeCommitMetaDetail(rootPath: string, commitHash: string) {
  const selectedCommit = await resolveGitTreeCommit(rootPath, commitHash)
  return { selectedCommit }
}

async function getGitTreeCommitFilesDetail(rootPath: string, commitHash: string) {
  const selectedCommit = await resolveGitTreeCommit(rootPath, commitHash)
  if (!selectedCommit?.hash) return { selectedCommitFiles: [] }
  const selectedCommitFiles = await loadGitTreeCommitFiles(rootPath, selectedCommit)
  return { selectedCommitFiles }
}

async function getGitTreeCommitSelectedFilePathDetail(rootPath: string, commitHash: string, filePath?: string) {
  const selectedCommit = await resolveGitTreeCommit(rootPath, commitHash)
  if (!selectedCommit?.hash) return { selectedFilePath: '' }
  const selectedCommitFiles = await loadGitTreeCommitFiles(rootPath, selectedCommit)
  const selectedFilePath = filePath && selectedCommitFiles.some((item) => item.filePath === filePath)
    ? filePath
    : selectedCommitFiles[0]?.filePath || ''
  if (selectedFilePath) saveGitTreeSelectionState('', selectedCommit.hash, selectedFilePath)
  return { selectedFilePath }
}

async function getGitTreeCommitPatchDetail(rootPath: string, commitHash: string, filePath?: string) {
  const selectedCommit = await resolveGitTreeCommit(rootPath, commitHash)
  if (!selectedCommit?.hash) return { selectedFilePatch: '' }
  let selectedFilePath = filePath || ''
  if (!selectedFilePath) {
    const selectedCommitFiles = await loadGitTreeCommitFiles(rootPath, selectedCommit)
    selectedFilePath = selectedCommitFiles[0]?.filePath || ''
  }
  if (!selectedFilePath) return { selectedFilePatch: '' }
  const selectedFilePatch = await loadGitTreeFilePatch(rootPath, selectedCommit, selectedFilePath)
  return { selectedFilePatch }
}

async function buildGitTreeProjectSummary(project: ReturnType<typeof listProjects>[number]): Promise<GitTreeProjectSummary> {
  const isRepo = await git.isGitRepository(project.rootPath).catch(() => false)
  if (!isRepo) {
    return {
      projectId: project.id,
      name: project.name,
      rootPath: project.rootPath,
      isRepo: false,
      currentBranch: '',
      aheadCount: 0,
      hasChanges: false,
      groupId: project.groupId,
    }
  }

  const [currentBranch, aheadCount, hasChanges] = await Promise.all([
    git.currentBranch(project.rootPath).catch(() => ''),
    git.aheadCount(project.rootPath).catch(() => 0),
    git.hasGitChanges(project.rootPath).catch(() => false),
  ])

  return {
    projectId: project.id,
    name: project.name,
    rootPath: project.rootPath,
    isRepo: true,
    currentBranch: currentBranch || 'HEAD',
    aheadCount,
    hasChanges,
    groupId: project.groupId,
  }
}

/**
 * 添加项目时读一次项目目录内的 .git，取到远程仓库地址后写入 SQLite。
 *
 * 这是 git 地址字段**唯一**一次与 .git 打交道的地方：写入之后该字段就完全独立，
 * 后续把 .git 改名 / 删除 / 把项目路径换到别处，都不会再影响已记录的地址。
 *
 * 非 Git 仓库、无 remote、git 不可用等情况都会拿到空串，此时按空串落库
 * （表示「添加时就拿不到地址」）。读取过程绝不抛错，不能让元信息采集失败影响项目创建。
 */
async function captureProjectGitAddress(projectId: string, rootPath: string): Promise<string> {
  let gitAddress = ''
  try {
    gitAddress = (await git.getRemoteUrl(rootPath)) || ''
  } catch (error) {
    console.warn('[project-git] 读取项目 .git 远程地址失败:', rootPath, error)
  }
  try {
    saveProjectGitRemote(projectId, gitAddress)
  } catch (error) {
    console.warn('[project-git] 写入项目 git 地址失败:', projectId, error)
  }
  return gitAddress
}

/**
 * 仅供左侧项目列表加载使用的轻量摘要：只判断「是否为 Git 仓库」。
 * 列表渲染只需要 isRepo 来区分可进入/不可进入，不再逐个计算当前分支、领先提交数、
 * 变更状态，避免项目较多时对每个项目重复打开 git 仓库做多次 git 操作而拖慢列表首屏。
 */
async function buildGitTreeProjectIsRepoSummary(project: ReturnType<typeof listProjects>[number]): Promise<GitTreeProjectSummary> {
  const isRepo = await git.isGitRepository(project.rootPath).catch(() => false)
  return {
    projectId: project.id,
    name: project.name,
    rootPath: project.rootPath,
    isRepo,
    currentBranch: '',
    aheadCount: 0,
    hasChanges: false,
    groupId: project.groupId,
  }
}

async function refreshGitTreeProjectSummary(project: ReturnType<typeof listProjects>[number]) {
  const summary = await buildGitTreeProjectSummary(project)
  updateGitTreeRepoSummary(summary)
  return summary
}

function normalizeGitBranchName(value: string) {
  return value.trim().replace(/^\/+/, '')
}

function sanitizeWorktreeName(value: string) {
  const normalized = value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/[\s]+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 80)
  return normalized || `worktree-${Date.now().toString(36)}`
}

function uniqueChildPath(parentDir: string, baseName: string) {
  const safeBase = sanitizeWorktreeName(baseName)
  let candidate = path.join(parentDir, safeBase)
  if (!existsSync(candidate)) return candidate
  for (let index = 2; index < 1000; index += 1) {
    candidate = path.join(parentDir, `${safeBase}-${index}`)
    if (!existsSync(candidate)) return candidate
  }
  return path.join(parentDir, `${safeBase}-${Date.now().toString(36)}`)
}

function resolveWorktreeProjectsRoot() {
  return path.join(getAgentsDir(), 'work-tree')
}

async function uniqueWorktreeBranchName(rootPath: string, baseName: string) {
  const base = `worktree/${sanitizeWorktreeName(baseName)}`
  let candidate = base
  let index = 2
  while (await git.branchExists(rootPath, candidate)) {
    candidate = `${base}-${index}`
    index += 1
  }
  return candidate
}

function normalizeGitRemoteBranchName(value: string, remote: string) {
  const branch = normalizeGitBranchName(value)
  const remotePrefix = `${remote}/`
  return branch.startsWith(remotePrefix) ? branch.slice(remotePrefix.length) : branch
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function withMacZshEnvironment(command: string) {
  if (process.platform !== 'darwin') return command
  return `zsh -lc ${shellQuote(`source ~/.zshrc >/dev/null 2>&1 || true\nsource ~/.bash_profile >/dev/null 2>&1 || true\n${command}`)}`
}

function normalizePushTarget(branch: string, current: string) {
  const selected = branch.trim() || current
  const remoteMatch = selected.match(/^([^/]+)\/(.+)$/)
  if (!remoteMatch) {
    return { remote: 'origin', refspec: selected, branch: selected }
  }
  return {
    remote: remoteMatch[1],
    refspec: `HEAD:${remoteMatch[2]}`,
    branch: selected,
  }
}

async function pushBranchesAndTrack(
  rootPath: string,
  remote: string,
  branches: { localBranch: string; remoteBranch?: string }[],
) {
  const normalizedRemote = remote.trim() || 'origin'
  const normalizedBranches = branches
    .map((item) => {
      const localBranch = normalizeGitBranchName(item.localBranch)
      if (!localBranch) return null
      const remoteBranch = normalizeGitBranchName(item.remoteBranch ?? '') || localBranch
      return { localBranch, remoteBranch }
    })
    .filter((item): item is { localBranch: string; remoteBranch: string } => Boolean(item))

  if (!normalizedBranches.length) throw new Error('请选择要推送的分支')

  const refspecs = normalizedBranches.map(({ localBranch, remoteBranch }) => (
    `refs/heads/${localBranch}:refs/heads/${remoteBranch}`
  ))
  const message = await git.pushRefspecs(rootPath, normalizedRemote, refspecs)

  for (const { localBranch, remoteBranch } of normalizedBranches) {
    await git.setUpstream(rootPath, localBranch, `${normalizedRemote}/${remoteBranch}`)
  }

  await git.fetchRemote(rootPath, normalizedRemote)

  return {
    remote: normalizedRemote,
    refspecs,
    branches: normalizedBranches,
    message,
  }
}

function assertCommandSucceeded(commandName: string, result: { stdout: string; stderr: string; exitCode: number | null }) {
  if (result.exitCode === 0) return
  const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
  throw new Error(`${commandName} failed${detail ? `: ${detail}` : ''}`)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function getAbortReason(signal: AbortSignal) {
  return (signal as AbortSignal & { reason?: unknown }).reason
}

function errorText(value: unknown) {
  if (value instanceof Error) {
    const extra = [
      value.name,
      value.message,
      (value as Error & { code?: unknown }).code,
      (value as Error & { cause?: unknown }).cause instanceof Error
        ? (value as Error & { cause?: Error }).cause?.message
        : (value as Error & { cause?: unknown }).cause,
    ]
    return extra.filter(Boolean).join(' ')
  }
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function isModelTurnTimeoutError(errorValue: unknown, signal: AbortSignal) {
  const reasonMessage = errorText(getAbortReason(signal))
  const errorMessage = errorText(errorValue)
  const combined = `${reasonMessage}\n${errorMessage}`.toLowerCase()
  const timeoutPatterns = [
    MODEL_TURN_TIMEOUT_MESSAGE.toLowerCase(),
    'timeout',
    'timed out',
    'etimedout',
    'request timeout',
    'socket hang up',
    'econnreset',
    'econnaborted',
    'network timeout',
    'read timeout',
    'write timeout',
    'gateway timeout',
    '504',
    'deadline exceeded',
    'aborted due to timeout',
  ]
  return timeoutPatterns.some((pattern) => combined.includes(pattern))
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(AgentErrors.ABORTED))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error(AgentErrors.ABORTED))
    }, { once: true })
  })
}

function startModelTurnTimeout(controller: AbortController) {
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new Error(MODEL_TURN_TIMEOUT_MESSAGE))
    }
  }, MODEL_TURN_TIMEOUT_MS)
  return () => clearTimeout(timer)
}

function modelTurnAbortError(errorValue: unknown, signal: AbortSignal) {
  return new Error(isModelTurnTimeoutError(errorValue, signal) ? MODEL_TURN_TIMEOUT_MESSAGE : AgentErrors.ABORTED)
}

function isManualAbortError(errorValue: unknown, signal: AbortSignal) {
  const reasonMessage = errorText(getAbortReason(signal))
  const errorMessage = errorText(errorValue)
  const combined = `${reasonMessage}\n${errorMessage}`.toLowerCase()
  return combined.includes(AgentErrors.ABORTED.toLowerCase())
}

function isModelTurnCancellationError(errorValue: unknown, signal: AbortSignal) {
  if (isModelTurnTimeoutError(errorValue, signal)) return false
  return isManualAbortError(errorValue, signal) || signal.aborted
}

/** 判定代码审查模型调用中的瞬时网络错误（服务端提前关闭连接等），这类错误值得重试。 */
function isTransientCodeReviewNetworkError(value: unknown) {
  const message = errorText(value).toLowerCase()
  return [
    'terminated other side closed',
    'other side closed',
    'fetch failed',
    'socket hang up',
    'econnreset',
    'econnaborted',
    'epipe',
    'connection closed',
    'network error',
  ].some((pattern) => message.includes(pattern))
}

/**
 * 代码审查模型调用：对瞬时网络错误自动重试，避免一次流中断就整体失败。
 * 仅在尚未输出任何内容或输出极少时重试，尽量降低重复段落风险。
 */
async function runCodeReviewModelWithRetry(
  model: ModelProfile,
  prompt: string,
  locale: AgentCodeReviewLocale,
  signal: AbortSignal,
  onProgress?: (event: CodeReviewProgressDelta) => void,
  logContext?: { sessionId?: string; userQuestion?: string },
) {
  const maxAttempts = 3
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let producedAny = false
    const guardProgress: typeof onProgress = (event) => {
      if (event.delta) producedAny = true
      onProgress?.(event)
    }
    try {
      return await generateCodeReviewTextWithModel(model, prompt, guardProgress, logContext, locale, signal)
    } catch (error) {
      if (signal.aborted) throw new Error(AgentErrors.ABORTED)
      lastError = error
      const retryable = isTransientCodeReviewNetworkError(error)
      // 若已经流出较多内容，重试会重复注入 partial 内容，这里不再重试。
      if (attempt >= maxAttempts || !retryable || producedAny) throw error
      await delay(1_000 * attempt)
    }
  }
  throw lastError
}

/**
 * 最终整合 prompt：把各批次文件审查结论合并为一份统一 Markdown。
 * 只包含各批次结论（远小于完整 diff），避免再一次超大体量请求。
 */
function buildCodeReviewAggregatePrompt(
  preview: AgentCodeReviewPreview,
  rules: string,
  locale: AgentCodeReviewLocale,
  chunkReviews: string[],
) {
  const isEnglish = locale === 'en'
  return [
    codeReviewMessage(locale, '请严格遵循用户提供的 CR 规则，将以下各批次文件变更的审查结论整合为一份完整、统一的最终代码审查 Markdown。', 'Follow the CR rules strictly and merge the per-chunk review conclusions into one complete, unified final Markdown review.'),
    codeReviewMessage(locale, '合并各批次结论，去除重复，保持逻辑顺序，确保覆盖所有批次的文件与问题，不要遗漏任何批次。', 'Merge the chunk conclusions, deduplicate, preserve logical order, cover all files and issues across all chunks, and do not omit any chunk.'),
    codeReviewMessage(locale, '必须按照规则要求的输出格式返回 Markdown。', 'Return Markdown in exactly the output format required by the rules.'),
    '',
    codeReviewMessage(locale, 'CR 规则：', 'CR rules:'),
    rules.trim(),
    '',
    codeReviewMessage(locale, `源分支：${preview.sourceBranch}`, `Source branch: ${preview.sourceBranch}`),
    codeReviewMessage(locale, `目标分支：${preview.targetBranch}`, `Target branch: ${preview.targetBranch}`),
    codeReviewMessage(locale, `本次变更共分为 ${chunkReviews.length} 批文件，以下为各批次审查结论：`, `The changes were split into ${chunkReviews.length} chunks. Below are the per-chunk review conclusions:`),
    chunkReviews.map((review, index) => (
      `\n---\n${codeReviewMessage(locale, `第 ${index + 1} 批结论`, `Chunk ${index + 1} conclusions`)}\n${review.trim()}`
    )).join('\n'),
    '',
    isEnglish ? 'Write the final aggregated review in English.' : '请使用简体中文输出最终整合后的审查结论。',
  ].join('\n')
}

/**
 * 代码审查生成：按文件分批喂给模型，避免超大 diff 被塞进单次请求导致服务端流式断连。
 * - 单批（diff 很小）：走原有单次调用路径，不额外汇总。
 * - 多批：逐批生成每批的审查结论（把前批结论传给后续批次作为上下文），
 *   最后再把各批结论整合成一份统一 Markdown。每个请求都在阈值内，降低断连概率。
 */
async function generateCodeReviewMarkdown(
  model: ModelProfile,
  preview: AgentCodeReviewPreview,
  rules: string,
  graphContext: string,
  locale: AgentCodeReviewLocale,
  signal: AbortSignal,
  onProgress?: (event: CodeReviewProgressDelta) => void,
  logContext?: { sessionId?: string; userQuestion?: string },
) {
  const throwIfAborted = () => {
    if (signal.aborted) throw new Error(AgentErrors.ABORTED)
  }
  const chunks = splitCodeReviewDiffChunks(preview)

  // 单批：直接走原有单次路径，避免多余的汇总调用。
  if (chunks.length <= 1) {
    const single = chunks[0] ?? {
      diff: preview.diff || '',
      meta: { index: 0, total: 1, bytes: 0, totalBytes: 0 },
    }
    const prompt = buildCodeReviewPrompt(
      preview,
      rules,
      graphContext,
      locale,
      single.diff,
      single.meta.total > 1 ? single.meta : undefined,
    )
    return runCodeReviewModelWithRetry(model, prompt, locale, signal, onProgress, logContext)
  }

  // 多批：逐批生成，并携带前批结论作为上下文（仅保留最近若干批，避免无限累积）。
  const chunkReviews: string[] = []
  for (const chunk of chunks) {
    throwIfAborted()
    const recentReviews = chunkReviews.slice(-CODE_REVIEW_PREVIOUS_REVIEWS_BATCHES).map((review, index) => (
      `${review.trim()}`
    )).join('\n\n---\n\n')
    const previousReviewsText = recentReviews
      ? recentReviews.slice(-CODE_REVIEW_PREVIOUS_REVIEWS_MAX_CHARS)
      : ''
    const previousContext = previousReviewsText
      ? '\n\n' + codeReviewMessage(
          locale,
          `以下是前 ${chunkReviews.length} 批已给出的审查结论（可能已截断）。请避免重复，聚焦本批新增内容，并在本批结论末尾用一句话说明与整体变更的关系。\n${previousReviewsText}`,
          `Below are the review conclusions from the previous ${chunkReviews.length} chunk(s) (possibly truncated). Avoid repeating them, focus on new content in this chunk, and end this chunk's conclusions with one sentence relating it to the whole change.\n${previousReviewsText}`,
        )
      : ''
    const prompt = buildCodeReviewPrompt(
      preview,
      rules,
      graphContext,
      locale,
      chunk.diff,
      chunk.meta,
    ) + previousContext
    const review = await runCodeReviewModelWithRetry(model, prompt, locale, signal, onProgress, logContext)
    chunkReviews.push(review)
  }

  // 最终整合：仅把各批结论（非完整 diff）交给模型汇总，请求体仍保持在阈值内。
  throwIfAborted()
  const finalPrompt = buildCodeReviewAggregatePrompt(preview, rules, locale, chunkReviews)
  const finalReview = await runCodeReviewModelWithRetry(model, finalPrompt, locale, signal, onProgress, logContext)
  const merged = finalReview.trim()
  if (merged) return merged
  return chunkReviews.filter(Boolean).join('\n\n---\n\n')
}

type RunAgentTurnResult = Awaited<ReturnType<typeof runAgentTurn>>

/**
 * 外层包装：只负责记录「这个会话此刻有一轮在跑」。
 *
 * 为什么要单独一个集合，而不是复用 activeRequests：
 *  - `activeRequests` 每次重试都会重建、在重试退避期间会被删掉，用它判断
 *    「本轮是否还在跑」会把退避中的那一两秒当成「已结束」，
 *    用户这时点补充提示词就会收到「本轮已结束」的假回执；
 *  - 而这一轮实际上还没结束（下一次尝试马上开始），补充完全来得及生效。
 *
 * 只有整轮的每一次尝试都结束（成功 / 放弃重试 / 中止）才会从这里移除，
 * 因此它就是 IPC 侧判断「能不能收下这条补充 / 结束请求」的唯一依据。
 */
const runningAgentTurns = new Set<string>()

/**
 * 这个会话此刻是否有一轮对话真的在跑（含「已受理、模型还没开始返回」的窗口期）。
 *
 * 两处状态合起来看才完整：
 *  - `startingRequests`：从收到发送请求起就置位，结束时才清 —— 覆盖准备阶段
 *    （快照工作区可能耗时），用户在这个窗口里点补充提示词不该被判成「已结束」；
 *  - `runningAgentTurns`：真正的模型循环期间（含超时重试的退避等待）。
 */
function isSessionTurnRunning(sessionId: string): boolean {
  return runningAgentTurns.has(sessionId) || startingRequests.has(sessionId)
}

async function runAgentTurnWithTimeoutRetry(
  sessionId: string,
  model: ModelProfile,
  messages: ChatMessage[],
  projectRootPath: string,
  locale: string | undefined,
  getTrustDepth: typeof getSessionTrustDepth,
  mode: 'agent_chat' | 'side_chat' | 'parallel_requirement',
): Promise<RunAgentTurnResult> {
  runningAgentTurns.add(sessionId)
  try {
    return await runAgentTurnAttempts(
      sessionId,
      model,
      messages,
      projectRootPath,
      locale,
      getTrustDepth,
      mode,
    )
  } finally {
    runningAgentTurns.delete(sessionId)
    /*
     * 整轮结束（成功 / 最终失败 / 中止）后信箱必须是空的。
     *
     * 重试期间不能清 —— 失败的尝试会把取走的内容放回信箱交给下一次尝试
     * （见 turn-runner 的 catch）；只有所有尝试都结束了，残留内容才是「用户没说出口的话」。
     */
    clearTurnInjection(sessionId)
    /*
     * 留痕同理：成功的回合已由 turn-runner 取走挂到助手消息上；走到这里还剩记录，
     * 说明这一轮最终失败 / 被中止，没有助手消息可挂，必须清掉，否则下一次提问
     * 会把上一轮的「补充过 / 立即结束过」错记到自己头上。
     */
    clearTurnIntervention(sessionId)
  }
}

async function runAgentTurnAttempts(
  sessionId: string,
  model: ModelProfile,
  messages: ChatMessage[],
  projectRootPath: string,
  locale: string | undefined,
  getTrustDepth: typeof getSessionTrustDepth,
  mode: 'agent_chat' | 'side_chat' | 'parallel_requirement',
): Promise<RunAgentTurnResult> {
  let lastRetryError: unknown
  // 耗时与轮数都按「一次提问 → 一次回答」统计，因此跨越重试循环累计：
  //  - `startedAt` 取进入本函数的时间，用户感知的等待时长含重试与退避；
  //  - `metrics.modelRounds` 由 runtime hooks 累加，失败尝试发起过的模型调用也会计入。
  const startedAt = Date.now()
  const metrics: TurnMetrics = { modelRounds: 0 }
  for (let attempt = 1; attempt <= MODEL_TURN_TIMEOUT_RETRY_ATTEMPTS; attempt += 1) {
    const turnId = crypto.randomUUID()
    const controller = new AbortController()
    activeRequests.set(sessionId, controller)
    if (abortRequestedBeforeActive.delete(sessionId)) {
      controller.abort(new Error(AgentErrors.ABORTED))
    }
    const stopModelTurnTimeout = startModelTurnTimeout(controller)
    try {
      if (attempt > 1) {
        recordRuntimeEvent({
          kind: 'pipeline_stage',
          threadId: sessionId,
          turnId,
          detail: {
            stage: 'retrying_model_turn',
            attempt,
            maxAttempts: MODEL_TURN_TIMEOUT_RETRY_ATTEMPTS,
            message: `正在重试第 ${attempt - 1} 次…`,
          },
        })
      }
      const result = await runAgentTurn(
        model,
        messages,
        { threadId: sessionId, turnId },
        controller.signal,
        projectRootPath,
        locale,
        getTrustDepth,
        mode,
        metrics,
      )
      // 耗时由本层回填（轮数由 runAgentTurn 内的 hooks 回填）。
      // 它统计的是「进入本轮请求 → 模型返回」的完整等待，含超时重试之间的退避等待；
      // 与界面计时器同量级，但起点略早（界面计时从过程面板挂载算起），
      // 因此最终展示值可能比计时器最后跳到的数字稍大一点，属于预期。
      return { ...result, durationMs: Date.now() - startedAt }
    } catch (e) {
      const isTimeoutError = isModelTurnTimeoutError(e, controller.signal)
      if (isModelTurnCancellationError(e, controller.signal)) {
        throw modelTurnAbortError(e, controller.signal)
      }

      lastRetryError = e
      if (attempt < MODEL_TURN_TIMEOUT_RETRY_ATTEMPTS) {
        const delayMs = MODEL_TURN_TIMEOUT_RETRY_BASE_DELAY_MS * (2 ** (attempt - 1))
        recordRuntimeEvent({
          kind: 'pipeline_stage',
          threadId: sessionId,
          turnId,
          detail: {
            stage: isTimeoutError ? 'model_turn_timeout_retry_scheduled' : 'model_turn_error_retry_scheduled',
            attempt,
            nextAttempt: attempt + 1,
            maxAttempts: MODEL_TURN_TIMEOUT_RETRY_ATTEMPTS,
            delayMs,
            error: errorText(e),
            message: isTimeoutError
              ? `模型响应超时，${Math.round(delayMs / 1000)} 秒后正在重试第 ${attempt} 次…`
              : `模型请求失败，${Math.round(delayMs / 1000)} 秒后正在重试第 ${attempt} 次…`,
          },
        })
        stopModelTurnTimeout()
        activeRequests.delete(sessionId)
        await delay(delayMs)
        continue
      }

      if (isTimeoutError) {
        throw modelTurnAbortError(e, controller.signal)
      }
      throw e
    } finally {
      stopModelTurnTimeout()
      activeRequests.delete(sessionId)
    }
  }
  throw lastRetryError ?? new Error(MODEL_TURN_TIMEOUT_MESSAGE)
}

/**
 * 会话标题日期前缀（格式 MMDD-，如 0911-）。
 * 取会话第一条用户提问的时间作为「当前日期」，若缺失则退回当前时间，
 * 这样标题里的日期始终等于该会话提出第一个问题的日期。
 */
function sessionTitleDatePrefix(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user')
  const resolved = firstUser?.createdAt ? new Date(firstUser.createdAt) : new Date()
  const date = Number.isNaN(resolved.getTime()) ? new Date() : resolved
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}${day}-`
}

function deriveTitle(messages: ChatMessage[], fallbackTitle: string): string {
  const firstUser = messages.find((m) => m.role === 'user')
  if (!firstUser) return fallbackTitle
  const base = firstUser.content.trim()
    || firstUser.attachments?.[0]?.name
    || ''
  if (!base) return fallbackTitle
  // 会话标题 = 日期前缀 + 第一个问题（截断 40 字）
  return sessionTitleDatePrefix(messages) + base.slice(0, 40) + (base.length > 40 ? '…' : '')
}

function formatModelErrorMessage(errorValue: unknown) {
  const message = errorValue instanceof Error
    ? errorValue.message
    : typeof errorValue === 'string'
      ? errorValue
      : ''
  if (message.trim() === AgentErrors.EMPTY_RESPONSE) return '模型未生成最终回答，请重试'
  return `模型返回错误：${message.trim() || '未知错误'}`
}

function laterIsoTime(a?: string, b?: string) {
  if (!a) return b ?? now()
  if (!b) return a
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b
}

function saveMainSessionPreservingLatestChildren(session: AgentSession) {
  // 用「只读元信息」替代 loadSession：回合保存只需要磁盘上的 title / 子会话，
  // 不需要把 49MB 的 messages_json 读出来再解析（实测省约 60ms/次）。
  const latest = loadSessionSaveOverlay(session.id)
  if (latest.exists) {
    // 主会话回合只负责更新主 messages/title 等字段；保存前保留磁盘上最新的子会话，
    // 避免模型长时间执行后用旧 session.childSessions 覆盖期间发生的子会话变更。
    session.childSessions = latest.childSessions
    // 回合进行中用户可能已重命名会话（重命名会写入 titleLocked=true）。此时内存里的 session
    // 仍是回合开始前加载的旧对象，直接保存会用旧标题覆盖用户刚改的名字。
    // 注意这里不能附加「内存里未锁定」的前置条件：会话若在更早的回合就已被重命名过，
    // 回合开始时内存加载到的 titleLocked 本来就是 true，附加该条件会让守卫失效，
    // 导致「已锁定但已过期」的内存标题覆盖用户本次的新名字。
    // 因此只要磁盘上标题处于锁定态，就一律以磁盘标题为准。
    if (latest.titleLocked) {
      session.title = latest.title
      session.titleLocked = true
      // 描述与标题同属用户在「编辑」弹窗中维护的元信息，同样以磁盘为准；
      // 不能因磁盘值为 undefined 就跳过，否则用户清空描述后会被内存里的旧值还原。
      session.description = latest.description
    }
  }
  saveSession(session)
  return session
}

function saveChildSessionPreservingLatestSession(
  session: AgentSession,
  childSessionId: string,
  childSession: AgentChildSession,
) {
  // 这里保持 loadSession 的完整读取：子会话回合只覆盖当前 childSession，
  // 主会话消息必须以磁盘最新为准——回合可能持续数分钟，期间用户可能删除/编辑了
  // 主会话消息，若用回合开始时的内存副本落盘就会把这些改动回滚。
  // （主会话保存路径没有这个需求，已在 saveMainSessionPreservingLatestChildren 改用轻量读取。）
  const latestSession = loadSession(session.id)
  if (latestSession) {
    // 子会话回合只覆盖当前 childSession；主会话消息和其它子会话都以磁盘最新为准。
    session.messages = latestSession.messages
    session.title = latestSession.title
    session.titleLocked = latestSession.titleLocked
    session.modelId = latestSession.modelId
    session.projectId = latestSession.projectId
    session.createdAt = latestSession.createdAt

    const latestChildSessions = latestSession.childSessions ?? []
    // 磁盘上已经没有这条子会话 = 回合进行中被用户删除了。
    // deleteChildSession 会顺带 abort 本回合，abort 之后必然走到这里的保存路径；
    // 若此时把内存里的 childSession 补回列表，刚删掉的子会话会被"复活"到数据库里，
    // 前端再删除就会报「会话不存在」。因此这里只保留磁盘现状，不再补写。
    if (latestChildSessions.some((item) => item.id === childSessionId)) {
      session.childSessions = latestChildSessions.map((item) =>
        item.id === childSessionId ? childSession : item,
      )
      session.updatedAt = laterIsoTime(latestSession.updatedAt, childSession.updatedAt)
    } else {
      session.childSessions = latestChildSessions
      session.updatedAt = latestSession.updatedAt
    }
  } else {
    // 父会话本身已被删除：不落盘，否则 equal upsert 会把整条主会话重建出来。
    return session
  }

  saveSession(session)
  return session
}

const activeRequests = new Map<string, AbortController>()
const activeCodeReviewRequests = new Map<string, { projectId: string; controller: AbortController }>()
const startingRequests = new Set<string>()
const abortRequestedBeforeActive = new Set<string>()
const turnBaselines = new Map<string, { cwd: string; baseline: Map<string, string> }>()

/** 「清除缓存」后台释放磁盘时，用来把最终状态回推给触发清理的窗口。 */
let cacheClearSender: Electron.WebContents | null = null

export const agentService = {
  getConfig() {
    return loadAgentConfig()
  },

  saveConfig(config: Parameters<typeof saveAgentConfig>[0]) {
    saveAgentConfig(config)
  },

  setActiveModel(modelId: string) {
    const config = loadAgentConfig()
    if (!config.models.some((m) => m.id === modelId)) {
      throw new Error(AgentErrors.MODEL_NOT_FOUND)
    }
    saveAgentConfig({ ...config, activeModelId: modelId })
  },

  setCoreAgent(mode: CoreAgentMode) {
    const config = loadAgentConfig()
    const next = normalizeCoreAgent(mode) ?? DEFAULT_CORE_AGENT
    saveAgentConfig({ ...config, coreAgent: next })
    return loadAgentConfig()
  },

  setProjectCoreAgent(projectId: string, mode: CoreAgentMode | '') {
    const normalized = mode === '' ? '' : (normalizeCoreAgent(mode) ?? DEFAULT_CORE_AGENT)
    return setProjectCoreAgent(projectId, normalized)
  },

  getResolvedCoreAgent(projectId?: string) {
    const project = projectId ? getProject(projectId) : getActiveProject()
    const config = loadAgentConfig()
    return resolveProjectCoreAgent(project, config)
  },

  setSessionModel(sessionId: string, modelId: string) {
    const config = loadAgentConfig()
    if (!config.models.some((m) => m.id === modelId)) {
      throw new Error(AgentErrors.MODEL_NOT_FOUND)
    }
    const session = setSessionModel(sessionId, modelId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    return session
  },

  scanExternalModelConfigs() {
    return scanExternalModelConfigsFromDisk()
  },

  importExternalModelConfigs(candidates: ExternalModelConfigCandidate[]) {
    const config = loadAgentConfig()
    const hasExistingCompleteModels = hasCompleteModelConfig(config)
    const currentModels = hasExistingCompleteModels
      ? config.models
      : []

    const importedModels = candidates
      .filter((candidate) => candidate.baseUrl.trim() && candidate.apiKey.trim() && candidate.modelId.trim())
      .map((candidate) => createModelProfile({
        name: candidate.name,
        baseUrl: candidate.baseUrl,
        apiKey: candidate.apiKey,
        modelId: candidate.modelId,
        protocol: candidate.protocol,
      }))

    const models = dedupeModelProfiles([...currentModels, ...importedModels])
    const activeModelId = models.some((model) => model.id === config.activeModelId)
      ? config.activeModelId
      : models[0]?.id ?? ''
    saveAgentConfig({
      ...config,
      models,
      activeModelId,
    })
    return loadAgentConfig()
  },

  getWorkspace() {
    return loadWorkspace()
  },

  listProjects() {
    return listProjects()
  },

  listProjectGroups() {
    return listProjectGroups()
  },

  createProjectGroup(name: string) {
    return createProjectGroupItem(name)
  },

  renameProjectGroup(groupId: string, name: string) {
    return renameProjectGroup(groupId, name)
  },

  deleteProjectGroup(groupId: string) {
    return removeProjectGroup(groupId)
  },

  setProjectGroup(projectId: string, groupId: string | null) {
    return setProjectGroup(projectId, groupId)
  },

  reorderProjectGroupProjects(groupId: string | null, projectIds: string[]) {
    return reorderProjectGroupProjects(groupId, projectIds)
  },

  reorderProjectGroups(groupIds: string[]) {
    return reorderProjectGroups(groupIds)
  },

  reorderProjects(projectIds: string[]) {
    return reorderProjects(projectIds)
  },

  getActiveProject() {
    return getActiveProject()
  },

  setActiveProject(id: string) {
    return setActiveProject(id)
  },

  async createProject(name: string, rootPath: string) {
    const project = createProject(name, rootPath)
    // 添加项目：读一次项目内 .git 注入 git 地址字段。此后该字段与 .git 无关，
    // 不再回源，避免 .git 改名/删除/项目搬移后地址被改写。
    await captureProjectGitAddress(project.id, project.rootPath)
    return project
  },

  /**
   * 「添加项目 → 从 URL 克隆」：把远程仓库克隆到本地目录，并直接登记为项目。
   * 克隆目标最终落在 targetDir/<仓库名>；同名目录已存在且非空时拒绝，避免覆盖用户目录。
   */
  async cloneProject(options: AgentCloneProjectOptions): Promise<AgentCloneProjectResult> {
    const url = String(options?.url || '').trim()
    if (!url) throw new Error(AgentErrors.PROJECT_CLONE_URL_REQUIRED)
    if (!isLikelyGitRemoteUrl(url)) throw new Error(AgentErrors.PROJECT_CLONE_URL_INVALID)

    const repositoryName = repositoryNameFromUrl(url) || 'repository'
    // targetPath 是「项目最终的文件夹完整路径」：用户重新指定过目标项目文件夹时传入，
    // 此时最后一级文件夹名由用户决定（可以与仓库名不同），克隆直接落在该路径。
    const targetPath = String(options?.targetPath || '').trim()
    let clonePath: string
    if (targetPath) {
      // 相对路径（用户只填了文件夹名）按「克隆目标路径」补全，避免落到进程 cwd 上。
      if (path.isAbsolute(targetPath)) {
        clonePath = path.resolve(targetPath)
      } else {
        const targetDir = String(options?.targetDir || '').trim()
        if (!targetDir) throw new Error(AgentErrors.PROJECT_CLONE_TARGET_REQUIRED)
        clonePath = path.resolve(targetDir, targetPath)
      }
      const parentDir = path.dirname(clonePath)
      if (existsSync(parentDir) && !statSync(parentDir).isDirectory()) {
        throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
      }
      mkdirSync(parentDir, { recursive: true })
    } else {
      const targetDir = String(options?.targetDir || '').trim()
      if (!targetDir) throw new Error(AgentErrors.PROJECT_CLONE_TARGET_REQUIRED)
      const resolvedTargetDir = path.resolve(targetDir)
      if (existsSync(resolvedTargetDir) && !statSync(resolvedTargetDir).isDirectory()) {
        throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
      }
      mkdirSync(resolvedTargetDir, { recursive: true })
      clonePath = path.join(resolvedTargetDir, repositoryName)
    }
    if (existsSync(clonePath)) {
      if (!statSync(clonePath).isDirectory()) {
        throw new Error(`${AgentErrors.PROJECT_CLONE_TARGET_NOT_EMPTY}: ${clonePath}`)
      }
      if (readdirSync(clonePath).length > 0) {
        throw new Error(`${AgentErrors.PROJECT_CLONE_TARGET_NOT_EMPTY}: ${clonePath}`)
      }
    }

    let branch = ''
    try {
      const result = await git.cloneRepository(url, clonePath)
      branch = result.branch
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${AgentErrors.PROJECT_CLONE_FAILED}: ${detail}`)
    }

    const projectName = String(options?.name || '').trim() || repositoryName
    const project = createProject(projectName, clonePath)
    // 克隆来源地址即项目 git 地址，直接作为项目字段写入，不再读 .git。
    try {
      saveProjectGitRemote(project.id, url)
    } catch (error) {
      console.warn('[project-git] 写入项目 git 地址失败:', project.id, error)
    }
    const groupId = typeof options?.groupId === 'string' ? options.groupId.trim() : ''
    if (groupId) {
      try {
        setProjectGroup(project.id, groupId)
      } catch {
        // 分组不存在等情况不影响克隆结果。
      }
    }
    return { project: getProject(project.id) ?? project, path: clonePath, branch }
  },

  getWorktreeProjectsRoot() {
    const worktreeRoot = resolveWorktreeProjectsRoot()
    mkdirSync(worktreeRoot, { recursive: true })
    return worktreeRoot
  },

  async createWorktreeProject(sourceProjectId: string, name: string) {
    const sourceProject = getProject(sourceProjectId)
    if (!sourceProject) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const trimmedName = name.trim()
    if (!trimmedName) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)
    await assertGitRepository(sourceProject.rootPath)

    const worktreeRoot = resolveWorktreeProjectsRoot()
    mkdirSync(worktreeRoot, { recursive: true })
    const worktreePath = uniqueChildPath(worktreeRoot, trimmedName)
    if (existsSync(worktreePath) && readdirSync(worktreePath).length > 0) {
      throw new Error(`工作树目录已存在且非空：${worktreePath}`)
    }
    const branch = await uniqueWorktreeBranchName(sourceProject.rootPath, trimmedName)
    await git.addWorktree(sourceProject.rootPath, worktreePath, branch)
    const project = addWorktreeProject(trimmedName, worktreePath, sourceProject)
    // 工作树项目继承源项目已记录的 git 地址字段，不再读 .git。
    // 源项目若没有地址（添加时目录不是仓库），这里保持为空即可。
    try {
      saveProjectGitRemote(project.id, readProjectGitRemoteRecord(sourceProjectId))
    } catch (error) {
      console.warn('[project-git] 写入项目 git 地址失败:', project.id, error)
    }
    return project
  },

  async renameProject(id: string, name: string, description?: string, rootPath?: string) {
    const trimmed = name.trim()
    if (!trimmed) throw new Error(AgentErrors.PROJECT_NAME_EMPTY)
    // git 地址是项目自带字段，改项目名称/描述/路径都不会动它：
    // 路径改到别的目录后地址依旧保留，用户看到的就是当初添加项目时注入的值。
    return renameProject(id, trimmed, description, rootPath)
  },

  async deleteProject(id: string) {
    const workspace = loadWorkspace()
    const project = workspace.projects.find((p) => p.id === id)
    if (!project) {
      throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    }

    if (project.isWorktree) {
      const sourceRootPath =
        (project.worktreeSourceProjectId ? getProject(project.worktreeSourceProjectId)?.rootPath : '')
        || project.worktreeSourceRootPath?.trim()
      if (!sourceRootPath) {
        // 源仓库信息缺失不再中断删除：此时工作树登记很可能已经不存在
        // （源项目已被删除、目录被手动清理等），仍然应该让用户把项目从列表里删掉，
        // 只把原因记入日志，目录残留由用户自行确认。
        console.warn('[worktree] 未找到 Worktree 源仓库，跳过 git worktree remove:', id, project.rootPath)
      } else {
        try {
          await git.removeWorktree(sourceRootPath, project.rootPath)
        } catch (error) {
          // 删除工作树时的 git 报错（如 “is not a working tree”、路径已不存在、
          // .git/worktrees 登记被手动清理等）一律不阻塞后续流程：
          // 项目记录、会话、git 地址字段仍按正常路径继续清理，
          // 保证用户始终能把这个 Worktree 项目从列表中删除。
          console.warn('[worktree] 删除工作树失败，跳过并继续删除项目:', project.rootPath, error)
        }
      }
    }

    const sessions = listSessions(id)
    for (const session of sessions) {
      deleteSession(session.id)
    }
    const active = removeProject(id)
    try {
      deleteProjectGitRemote(id)
    } catch (error) {
      console.warn('[project-git] 清理项目 Git 远程地址失败:', id, error)
    }
    return active
  },

  /**
   * 读取项目 git 地址（编辑项目弹窗只读展示）。
   * 纯字段读取：不回源 .git。历史项目（该字段引入前添加的）没有记录时返回空串，
   * 用户可在「添加时」的场景外自行忽略，不会因为目录里存在 .git 而被自动填充。
   */
  async getProjectGitRemote(projectId: string): Promise<string> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return readProjectGitRemoteRecord(projectId)
  },

  /**
   * 把「非 Git 项目」升级成 Git 仓库（编辑项目弹窗里的「配置git」）。
   *
   * 与「添加项目 → 从 URL 克隆」的区别：
   * - 就地 init，不下载任何内容：项目目录里现有的文件原样保留，只补 .git 与 origin；
   * - 落点固定是项目已保存的 rootPath（不接受调用方传路径），因此项目 id、分组、
   *   历史会话都不变，升级后左侧列表与 git-tree 面板立刻能看到这个仓库。
   *
   * 地址写入用的是同一条项目字段通道（saveProjectGitRemote），所以升级完成后
   * 编辑弹窗里的 git 地址、以及后续「拉取git仓库」恢复目录都直接复用，不需要额外回源 .git。
   */
  async initProjectGitRepository(
    projectId: string,
    gitAddress: string,
  ): Promise<{ project: ReturnType<typeof getProject>; path: string; branch: string }> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const url = String(gitAddress || '').trim()
    if (!url) throw new Error(AgentErrors.PROJECT_GIT_INIT_URL_REQUIRED)
    if (!isLikelyGitRemoteUrl(url)) throw new Error(AgentErrors.PROJECT_GIT_INIT_URL_INVALID)

    const rootPath = project.rootPath.trim()
    if (!rootPath) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
    if (!existsSync(rootPath)) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
    if (!statSync(rootPath).isDirectory()) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)

    let branch = ''
    try {
      const result = await git.initRepositoryWithRemote(rootPath, url)
      branch = result.branch
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${AgentErrors.PROJECT_GIT_INIT_FAILED}: ${detail}`)
    }

    try {
      saveProjectGitRemote(projectId, url)
    } catch (error) {
      console.warn('[project-git] 写入项目 git 地址失败:', projectId, error)
    }

    // git-tree 面板的仓库摘要缓存里 isRepo 还是 false，这里顺手刷新一次，
    // 免得用户切到「Git 树」还要等下一次列表刷新才看到这个项目。
    // syncGitTreeProjects 负责把项目登记进 Git 树库（新建项目可能还没登记），
    // 否则 updateGitTreeRepoSummary 找不到记录会直接跳过。
    try {
      syncGitTreeProjects(listProjects())
      await refreshGitTreeProjectSummary(getProject(projectId) ?? project)
    } catch (error) {
      console.warn('[project-git] 刷新 Git 树仓库摘要失败:', projectId, error)
    }

    return { project: getProject(projectId) ?? project, path: rootPath, branch }
  },

  /**
   * 删除项目的 git 配置（编辑项目弹窗里的「删除git配置」）。
   *
   * 语义与「删除项目」严格区分：只移除项目目录里的 .git，工作区里的文件、项目记录、
   * 分组、历史会话都原样保留，项目退回普通文件夹（之后仍可重新「配置git」）。
   *
   * 同时清空项目已记录的 git 地址：地址字段虽然是「项目自带属性」，但用户在弹窗里
   * 点的是「删除git配置」，如果地址还留在输入框里，看起来就像没删干净。清空后
   * git 地址回到「添加项目时未获取到」，且「配置git」入口重新出现，可再次配置。
   */
  async removeProjectGitRepository(
    projectId: string,
  ): Promise<{ project: ReturnType<typeof getProject>; path: string; removed: boolean }> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const rootPath = project.rootPath.trim()
    if (!rootPath) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
    if (!existsSync(rootPath)) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
    if (!statSync(rootPath).isDirectory()) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)

    let removed = false
    try {
      const result = await git.removeGitMetadata(rootPath)
      removed = result.removed
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${AgentErrors.PROJECT_GIT_REMOVE_FAILED}: ${detail}`)
    }
    // 目录里本来就没有 .git 时不再静默成功：明确告诉用户「这里没有可删除的 git 配置」，
    // 避免误以为删掉了一个真实存在的仓库。判定以「就地是否存在 .git」为准，
    // 与 isGitRepository 的 discover 语义不同（父级目录是仓库时不该算这个项目自己的配置）。
    if (!removed) throw new Error(AgentErrors.PROJECT_GIT_REMOVE_NOT_REPO)

    try {
      deleteProjectGitRemote(projectId)
    } catch (error) {
      console.warn('[project-git] 清理项目 git 地址失败:', projectId, error)
    }

    // git-tree 面板缓存里这个项目仍是 isRepo: true，顺手刷新成 false，
    // 否则「Git 树」里还会把这个已经不是仓库的项目当成可进入的仓库。
    try {
      syncGitTreeProjects(listProjects())
      await refreshGitTreeProjectSummary(getProject(projectId) ?? project)
    } catch (error) {
      console.warn('[project-git] 刷新 Git 树仓库摘要失败:', projectId, error)
    }

    return { project: getProject(projectId) ?? project, path: rootPath, removed }
  },

  /**
   * 项目路径已不存在时，用项目已记录的 git 地址把仓库重新拉回项目路径。
   *
   * 与「添加项目」无任何关系：地址来自项目自带字段（不回源 .git），落点就是项目当前
   * 配置的 rootPath，因此项目名称、分组、历史会话都原样保留，只是把目录找回来。
   *
   * 实现方式：不在应用内子进程克隆，而是打开用户自己的「终端」执行 git clone。
   * 理由是实测跨区网络下同一个仓库可能耗时 15s～数分钟，放在应用内克隆既没有可信的
   * 进度反馈，又容易出现「界面一直转圈 / 报一堆 libgit2 内部错误（如 .lock 文件）」，
   * 用户既看不懂也无法介入。交给终端后：进度、凭据交互（含私有库账号密码 / SSH 口令）
   * 都回到用户熟悉的原生体验里，应用只负责把命令写对。
   *
   * 命令用 `cd <项目父目录> && git clone <地址> <项目目录名>`：
   * - 父级目录不存在时先 mkdir -p 补齐，避免「目录层级缺失」导致 cd 失败；
   * - 只 clone 到项目名这一级，不会因为父目录已存在而报「目标目录已存在」。
   */
  async pullProjectGitRemote(projectId: string): Promise<{ path: string; branch: string }> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const gitAddress = readProjectGitRemoteRecord(projectId).trim()
    if (!gitAddress) throw new Error(AgentErrors.PROJECT_GIT_REMOTE_REQUIRED)

    const targetPath = project.rootPath.trim()
    if (!targetPath) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)

    // 只剩一种情况需要拦：目标目录已存在且非空。它不会随时间变空，提前给出提示比
    // 让用户在终端里看 git 自己的报错更清楚。
    if (existsSync(targetPath)) {
      if (!statSync(targetPath).isDirectory()) throw new Error(AgentErrors.PROJECT_ROOT_INVALID)
      if (readdirSync(targetPath).length > 0) {
        throw new Error(`${AgentErrors.PROJECT_CLONE_TARGET_NOT_EMPTY}: ${targetPath}`)
      }
    }

    const parentPath = path.dirname(targetPath)
    // 项目路径可能是多级目录：父级缺失时一并创建，避免终端里 cd 失败。
    // 这里只建父级，项目目录本身留给 git clone 创建（空目录虽可clone进去，
    // 但让 git 自己创建语义更清晰）。
    try {
      mkdirSync(parentPath, { recursive: true })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${AgentErrors.PROJECT_CLONE_FAILED}: ${detail}`)
    }

    const cloneName = path.basename(targetPath)
    const command = `cd ${shellQuote(parentPath)} && git clone ${shellQuote(gitAddress)} ${shellQuote(cloneName)}`
    try {
      await openMacTerminal(command, parentPath, undefined, { title: `拉取 ${cloneName}` })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${AgentErrors.PROJECT_CLONE_FAILED}: ${detail}`)
    }

    // 终端是异步执行的：这里只表示「命令已交给终端」，目录要等 clone 跑完才出现。
    // 因此不返回分支（此时无从得知），界面也不应立刻把它当作已恢复。
    return { path: targetPath, branch: '' }
  },

  listProjectPresetTasks(projectId: string) {
    return listProjectPresetTasks(projectId)
  },

  createProjectPresetTask(projectId: string, draft: ProjectPresetTaskDraft) {
    return createProjectPresetTaskItem(projectId, draft)
  },

  updateProjectPresetTask(projectId: string, taskId: string, draft: ProjectPresetTaskDraft) {
    return updateProjectPresetTaskItem(projectId, taskId, draft)
  },

  deleteProjectPresetTask(projectId: string, taskId: string) {
    deleteProjectPresetTaskItem(projectId, taskId)
  },

  getParallelRequirements(projectId: string) {
    return getParallelRequirements(projectId)
  },

  saveParallelRequirements(projectId: string, data: ParallelRequirementsData) {
    return saveParallelRequirements(projectId, data)
  },

  async sendParallelRequirementMessage(
    projectId: string,
    requirementId: string,
    payload: SendMessagePayload,
  ): Promise<AgentChildSession> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const data = getParallelRequirements(projectId)
    const group = data.groups.find((entry) => entry.items.some((item) => item.id === requirementId))
    const item = group?.items.find((entry) => entry.id === requirementId)
    if (!group || !item) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const config = loadAgentConfig()
    const model = item.parallelChildSession?.modelId
      ? config.models.find((entry) => entry.id === item.parallelChildSession?.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const attachments = payload.attachments?.length ? payload.attachments : undefined
    if (!content && !attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const timestamp = now()
    const childSession: AgentChildSession = item.parallelChildSession ?? {
      id: crypto.randomUUID(),
      title: item.title,
      modelId: model.id,
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: [],
    }
    childSession.title = item.title
    appendUserMessageOnce(childSession.messages, content, attachments, payload.slashChips)
    childSession.updatedAt = now()
    item.parallelChildSession = childSession
    item.updatedAt = childSession.updatedAt
    group.updatedAt = childSession.updatedAt
    // 隔离子会话用户消息发送后立即持久化到多需求隔离串行数据中。
    saveParallelRequirements(projectId, data)

    sessionTrustDepths.set(childSession.id, payload.trustDepth ?? getSessionTrustDepth(childSession.id))
    startingRequests.add(childSession.id)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(childSession.id, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        childSession.id,
        model,
        childSession.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'parallel_requirement',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      childSession.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      childSession.updatedAt = now()
      item.parallelChildSession = childSession
      item.updatedAt = childSession.updatedAt
      group.updatedAt = childSession.updatedAt
      saveParallelRequirements(projectId, data)
      return childSession
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        childSession.updatedAt = now()
        item.parallelChildSession = childSession
        item.updatedAt = childSession.updatedAt
        group.updatedAt = childSession.updatedAt
        saveParallelRequirements(projectId, data)
        throw e
      }
      childSession.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      childSession.updatedAt = now()
      item.parallelChildSession = childSession
      item.updatedAt = childSession.updatedAt
      group.updatedAt = childSession.updatedAt
      saveParallelRequirements(projectId, data)
      throw e
    } finally {
      startingRequests.delete(childSession.id)
      turnBaselines.delete(childSession.id)
    }
  },

  async editLastParallelRequirementMessage(
    projectId: string,
    requirementId: string,
    messageId: string,
    payload: SendMessagePayload,
  ): Promise<AgentChildSession> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const data = getParallelRequirements(projectId)
    const group = data.groups.find((entry) => entry.items.some((item) => item.id === requirementId))
    const item = group?.items.find((entry) => entry.id === requirementId)
    const childSession = item?.parallelChildSession
    if (!group || !item || !childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const config = loadAgentConfig()
    const model = childSession.modelId
      ? config.models.find((entry) => entry.id === childSession.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const userMessage = replaceLastUserMessage(childSession.messages, messageId, content, payload.attachments, payload.slashChips)
    if (!content && !userMessage.attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    sessionTrustDepths.set(childSession.id, payload.trustDepth ?? getSessionTrustDepth(childSession.id))
    startingRequests.add(childSession.id)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(childSession.id, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        childSession.id,
        model,
        childSession.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'parallel_requirement',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      childSession.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      childSession.updatedAt = now()
      item.parallelChildSession = childSession
      item.updatedAt = childSession.updatedAt
      group.updatedAt = childSession.updatedAt
      saveParallelRequirements(projectId, data)
      return childSession
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        childSession.updatedAt = now()
        item.parallelChildSession = childSession
        item.updatedAt = childSession.updatedAt
        group.updatedAt = childSession.updatedAt
        saveParallelRequirements(projectId, data)
        throw e
      }
      childSession.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      childSession.updatedAt = now()
      item.parallelChildSession = childSession
      item.updatedAt = childSession.updatedAt
      group.updatedAt = childSession.updatedAt
      saveParallelRequirements(projectId, data)
      throw e
    } finally {
      startingRequests.delete(childSession.id)
      turnBaselines.delete(childSession.id)
    }
  },

  async runProjectPresetTask(projectId: string, taskId: string): Promise<ProjectPresetTaskRunResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const task = (project.presetTasks ?? []).find((item) => item.id === taskId)
    if (!task) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    if (task.type === 'silent_shell') {
      const result = await runCommand(withMacZshEnvironment(task.content), project.rootPath)
      return {
        ok: result.exitCode === 0,
        message: [
          result.stdout,
          result.stderr ? `stderr:\n${result.stderr}` : '',
          result.exitCode !== 0 ? `exit code: ${result.exitCode ?? 'unknown'}` : '',
        ].filter(Boolean).join('\n\n') || '执行完成，无输出内容',
      }
    }

    if (task.type === 'terminal_shell') {
      const message = await openMacTerminal(task.content, project.rootPath, undefined, {
        autoClose: task.autoClose === true,
        title: buildTerminalTitle(task.name, task.content),
      })
      return { ok: true, message }
    }

    if (task.type === 'multi_terminal') {
      const commands = (task.terminalCommands ?? []).filter((command) => command.command.trim())
      if (!commands.length) {
        return { ok: false, message: 'no terminal commands configured' }
      }
      await Promise.all(commands.map((command, index) => openMacTerminal(
        command.command,
        project.rootPath,
        undefined,
        {
          autoClose: command.autoClose === true,
          title: buildTerminalTitle(command.name || `${task.name} ${index + 1}`, command.command),
        },
      )))
      return { ok: true, message: `opened ${commands.length} Terminal sessions` }
    }

    if (task.type === 'ai_task') {
      const model = getActiveModel(loadAgentConfig())
      if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)
      const session = createSession(projectId, task.name)
      session.titleLocked = true
      saveSession(session)
      if (!sendAgentMessage) throw new Error(AgentErrors.NO_ACTIVE_MODEL)
      const updated = await sendAgentMessage(session.id, { content: task.content })
      return {
        ok: true,
        message: updated.messages.at(-1)?.content || task.name,
        sessionId: updated.id,
      }
    }

    if (task.type === 'workflow') {
      if (!task.workflowId) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
      const workflow = workflowService.getWorkflow(task.workflowId)
      if (!workflow) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
      // 引用方追加传入的参数（选填）：与开始节点运行参数合并，引用方同名参数优先
      const extraInput = task.workflowInput?.trim()
        ? parseRunInputJson(task.workflowInput)
        : {}
      const run = await workflowService.runWorkflow(workflow, {
        projectRoot: project.rootPath,
        taskContent: task.content,
        ...extraInput,
      })
      return { ok: true, message: task.name, workflowRunId: run.id }
    }

    if (task.type === 'markdown') {
      const session = createSession(projectId, task.name)
      session.titleLocked = true
      session.messages.push(makeMessage('assistant', task.content))
      session.updatedAt = now()
      saveSession(session)
      return { ok: true, message: task.name, sessionId: session.id }
    }

    return { ok: false, message: task.name }
  },

  async runProjectPresetTerminalCommand(
    projectId: string,
    taskId: string,
    commandId: string,
  ): Promise<ProjectPresetTaskRunResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const task = (project.presetTasks ?? []).find((item) => item.id === taskId)
    if (!task) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const command = (task.terminalCommands ?? []).find((item) => item.id === commandId)
    if (!command?.command.trim()) {
      return { ok: false, message: 'terminal command not configured' }
    }
    const message = await openMacTerminal(command.command, project.rootPath, undefined, {
      autoClose: command.autoClose === true,
      title: buildTerminalTitle(command.name, command.command),
    })
    return { ok: true, message }
  },

  listSessions(projectId?: string) {
    return listSessions(projectId)
  },

  listArchivedSessions(projectId: string, page?: number, pageSize?: number, keyword?: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return listArchivedSessions(projectId, page, pageSize, keyword)
  },

  getArchivedSessionDetail(id: string) {
    return getArchivedSessionDetail(id)
  },

  restoreArchivedSession(id: string) {
    const restored = restoreArchivedSession(id)
    if (!restored) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    return restored
  },

  archiveSession(id: string) {
    const archived = archiveSession(id)
    if (!archived) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    activeRequests.get(id)?.abort()
    activeRequests.delete(id)
    turnBaselines.delete(id)
    sessionTrustDepths.delete(id)
    return archived
  },

  archiveChildSession(sessionId: string, childSessionId: string) {
    const archived = archiveChildSession(sessionId, childSessionId)
    if (!archived) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    activeRequests.get(childSessionId)?.abort()
    activeRequests.delete(childSessionId)
    turnBaselines.delete(childSessionId)
    sessionTrustDepths.delete(childSessionId)
    return archived
  },

  getSession(id: string) {
    return loadSession(id)
  },

  loadRuntimeEvents(sessionId: string, sinceSeq: number) {
    return loadRuntimeEventsSince(sessionId, sinceSeq)
  },

  createSession(projectId?: string, title?: string) {
    return createSession(projectId, title)
  },

  removeSession(id: string) {
    deleteSession(id)
  },

  deleteMessage(sessionId: string, messageId: string): AgentSession {
    if (activeRequests.has(sessionId) || startingRequests.has(sessionId)) {
      throw new Error('会话生成中，暂不可删除消息')
    }
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    if (!session.messages.some((message) => message.id === messageId)) {
      throw new Error(AgentErrors.SESSION_NOT_FOUND)
    }

    session.messages = session.messages.filter((message) => message.id !== messageId)
    session.updatedAt = now()
    if (!session.titleLocked) {
      session.title = deriveTitle(session.messages, session.title)
    }
    saveMainSessionPreservingLatestChildren(session)
    return session
  },

  clearSessionMessages(sessionId: string): AgentSession {
    if (activeRequests.has(sessionId) || startingRequests.has(sessionId)) {
      throw new Error('会话生成中，暂不可清空消息')
    }
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    session.messages = []
    session.updatedAt = now()
    // 清空历史后会话仍保留（保留 id、childSessions、元信息等），标题回退为默认新会话标题
    // 以便用户直接在新会话中继续提问。
    if (!session.titleLocked) {
      session.title = 'agent.newChat'
    }
    saveMainSessionPreservingLatestChildren(session)
    return session
  },

  deleteChildSessionMessage(sessionId: string, childSessionId: string, messageId: string): AgentChildSession {
    if (activeRequests.has(childSessionId) || startingRequests.has(childSessionId)) {
      throw new Error('会话生成中，暂不可删除消息')
    }
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    const childSession = session.childSessions?.find((item) => item.id === childSessionId)
    if (!childSession || !childSession.messages.some((message) => message.id === messageId)) {
      throw new Error(AgentErrors.SESSION_NOT_FOUND)
    }

    childSession.messages = childSession.messages.filter((message) => message.id !== messageId)
    childSession.updatedAt = now()
    session.updatedAt = childSession.updatedAt
    saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
    return childSession
  },

  deleteParallelRequirementMessage(projectId: string, requirementId: string, messageId: string): AgentChildSession {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const data = getParallelRequirements(projectId)
    const group = data.groups.find((entry) => entry.items.some((item) => item.id === requirementId))
    const item = group?.items.find((entry) => entry.id === requirementId)
    const childSession = item?.parallelChildSession
    if (!group || !item || !childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    if (activeRequests.has(childSession.id) || startingRequests.has(childSession.id)) {
      throw new Error('会话生成中，暂不可删除消息')
    }
    if (!childSession.messages.some((message) => message.id === messageId)) {
      throw new Error(AgentErrors.SESSION_NOT_FOUND)
    }

    childSession.messages = childSession.messages.filter((message) => message.id !== messageId)
    childSession.updatedAt = now()
    item.parallelChildSession = childSession
    item.updatedAt = childSession.updatedAt
    group.updatedAt = childSession.updatedAt
    saveParallelRequirements(projectId, data)
    return childSession
  },

  renameSession(id: string, title: string, description?: string) {
    const trimmed = title.trim()
    if (!trimmed) throw new Error(AgentErrors.SESSION_TITLE_EMPTY)

    const session = renameSession(id, trimmed, description)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    return session
  },

  moveSessionToProject(sessionId: string, targetProjectId: string) {
    if (activeRequests.has(sessionId)) throw new Error('会话生成中，暂不可移动')
    const session = moveSessionToProject(sessionId, targetProjectId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    return session
  },

  async sendMessage(sessionId: string, payload: SendMessagePayload): Promise<AgentSession> {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const project = getProject(session.projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const config = loadAgentConfig()
    const model = session.modelId
      ? config.models.find((item) => item.id === session.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const attachments = payload.attachments?.length ? payload.attachments : undefined
    if (!content && !attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const userMessage = makeMessage('user', content, {
      attachments,
      slashChips: payload.slashChips?.length ? payload.slashChips : undefined,
    })
    session.messages.push(userMessage)
    session.updatedAt = now()
    if (!session.titleLocked) {
      session.title = deriveTitle(session.messages, session.title)
    }
    // 用户消息发送后立即持久化，避免模型未返回/报错/切换会话时丢失本次提问。
    saveMainSessionPreservingLatestChildren(session)

    sessionTrustDepths.set(sessionId, payload.trustDepth ?? getSessionTrustDepth(sessionId))
    startingRequests.add(sessionId)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(sessionId, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        sessionId,
        model,
        session.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'agent_chat',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      session.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      session.updatedAt = now()
      if (!session.titleLocked) {
        session.title = deriveTitle(session.messages, session.title)
      }

      saveMainSessionPreservingLatestChildren(session)
      return session
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        session.updatedAt = now()
        if (!session.titleLocked) {
          session.title = deriveTitle(session.messages, session.title)
        }
        saveMainSessionPreservingLatestChildren(session)
        throw e
      }
      session.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      session.updatedAt = now()
      if (!session.titleLocked) {
        session.title = deriveTitle(session.messages, session.title)
      }
      saveMainSessionPreservingLatestChildren(session)
      throw e
    } finally {
      startingRequests.delete(sessionId)
      turnBaselines.delete(sessionId)
    }
  },

  async editLastMessage(sessionId: string, messageId: string, payload: SendMessagePayload): Promise<AgentSession> {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const project = getProject(session.projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const config = loadAgentConfig()
    const model = session.modelId
      ? config.models.find((item) => item.id === session.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const userMessage = replaceLastUserMessage(session.messages, messageId, content, payload.attachments, payload.slashChips)
    if (!content && !userMessage.attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    sessionTrustDepths.set(sessionId, payload.trustDepth ?? getSessionTrustDepth(sessionId))
    startingRequests.add(sessionId)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(sessionId, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        sessionId,
        model,
        session.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'agent_chat',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      session.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      session.updatedAt = now()
      if (!session.titleLocked) {
        session.title = deriveTitle(session.messages, session.title)
      }
      saveMainSessionPreservingLatestChildren(session)
      return session
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        session.updatedAt = now()
        if (!session.titleLocked) {
          session.title = deriveTitle(session.messages, session.title)
        }
        saveMainSessionPreservingLatestChildren(session)
        throw e
      }
      session.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      session.updatedAt = now()
      if (!session.titleLocked) {
        session.title = deriveTitle(session.messages, session.title)
      }
      saveMainSessionPreservingLatestChildren(session)
      throw e
    } finally {
      startingRequests.delete(sessionId)
      turnBaselines.delete(sessionId)
    }
  },

  async generateBranchName(projectId: string, options: AgentGenerateBranchNameOptions): Promise<string> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const title = options.title.trim()
    if (!title) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const config = loadAgentConfig()
    const model = getActiveModel(config)
    if (!model) {
      return uniqueGeneratedBranchName(formatGeneratedBranchName(title, title), options.existingBranches)
    }

    const segment = await withTimeout(
      generateBranchSegmentWithModel(model, title),
      GIT_BRANCH_NAME_GENERATE_TIMEOUT_MS,
      `${AgentErrors.TOOL_FAILED}:branch name generation timeout`,
    )
    return uniqueGeneratedBranchName(formatGeneratedBranchName(segment, title), options.existingBranches)
  },

  async generateGitCommitMessage(
    projectId: string,
    sessionId?: string,
    options?: AgentGenerateGitCommitOptions,
  ): Promise<string> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    await assertHasGitChanges(project.rootPath)

    const config = loadAgentConfig()
    const session = sessionId ? loadSession(sessionId) : null
    const model = session?.modelId
      ? config.models.find((item) => item.id === session.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const output = (await git.buildGitWorkspaceSummary(project.rootPath)).trim()
    if (!output) return ''

    const compactOutput = compactGitSummaryForCommitMessage(output)
    const message = await withTimeout(
      generateCommitTextWithModel(model, buildCommitPrompt(compactOutput, options)),
      GIT_COMMIT_MESSAGE_GENERATE_TIMEOUT_MS,
      `${AgentErrors.TOOL_FAILED}:git commit message generation timeout`,
    )
    if (!message) throw new Error(AgentErrors.EMPTY_RESPONSE)
    return message
  },

  /**
   * 「沉淀技术文档」：读取指定会话，交给模型总结成一篇可长期沉淀的 Markdown 技术文档。
   *
   * 会话内容从磁盘（SQLite）重新加载而不是信任渲染层传来的副本：
   * 生成期间用户可能仍在别的窗口改动会话，以磁盘为准才能保证沉淀的是真实记录。
   * 标题与正文都由模型生成；落库到「文档」模块由渲染层负责（它才知道用户选了哪个空间）。
   *
   * `sessionId` 可能是**子会话 id**（右侧子会话标签的沉淀入口）：
   * 子会话消息存在主会话行的 child_sessions 里，磁盘上并不存在以该 id 为主键的会话，
   * 因此这里先把「会话」统一解析成一份带 messages 的视图，下面的提示词拼装完全按同一套逻辑走；
   * 项目归属仍按所属主会话取（子会话没有自己的 projectId）。
   * 解析不到时按会话不存在处理，避免把「查错会话」这种真问题翻译成「没有内容」。
   */
  async generateTechnicalDoc(sessionId: string, fallbackTitle?: string): Promise<AgentTechnicalDocDraft> {
    const resolved = resolveTechnicalDocSession(sessionId)
    if (!resolved) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    const { session, messages } = resolved
    if (!messages.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const project = getProject(session.projectId)
    const config = loadAgentConfig()
    const model = session.modelId
      ? config.models.find((item) => item.id === session.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    // 模型选择、项目信息都取自所属主会话；标题/消息体换成子会话自己的，
    // 后续提示词拼装与日志里的「沉淀技术文档：x」都因此指向真正被沉淀的那次对话。
    const source: AgentSession = {
      ...session,
      id: resolved.sourceId,
      title: resolved.title || session.title,
      messages,
    }
    const prompt = buildTechnicalDocPrompt(source, project?.name ?? '', project?.rootPath ?? '')
    const output = await withTimeout(
      generateTechnicalDocTextWithModel(model, prompt, {
        sessionId: source.id,
        userQuestion: `沉淀技术文档：${source.title || source.id}`,
      }),
      TECHNICAL_DOC_GENERATE_TIMEOUT_MS,
      '技术文档生成超时，请稍后重试',
    )
    if (!output.trim()) throw new Error(AgentErrors.EMPTY_RESPONSE)

    const draft = parseTechnicalDocDraft(output, (fallbackTitle ?? '').trim() || source.title || '会话技术文档')
    if (!draft.content.trim()) throw new Error(AgentErrors.EMPTY_RESPONSE)
    return draft
  },

  /**
   * 推断「追问建议」，并把结果落到对应助手消息上（落盘后可随历史回放）。
   *
   * 三个入口共用这一个方法（主会话 / 侧栏子会话 / 多需求隔离子会话），
   * 差异只在落盘位置，由 `request` 里的归属字段决定。
   *
   * 失败一律返回空数组而不是抛错：这是纯增强层，界面上没有「追问建议加载失败」
   * 这种错误态 —— 只要安静地没有按钮即可。真正的系统性问题仍会进模型日志。
   */
  async suggestFollowUps(request: AgentFollowUpSuggestRequest): Promise<AgentFollowUpSuggestResult> {
    const question = request.question?.trim() ?? ''
    const answer = request.answer?.trim() ?? ''
    // 没有回答就没有「下一步」可言：这种调用直接返回，连模型都不必发。
    if (!answer) return { suggestions: [] }

    const config = loadAgentConfig()
    // 开关默认开启（见 AgentConfig.followUpSuggestions 的注释）。
    if (config.followUpSuggestions === false) return { suggestions: [] }

    const model = (() => {
      // 优先跟随这条会话自己选定的模型，与「沉淀技术文档」同一套口径。
      const session = request.sessionId ? loadSession(request.sessionId) : null
      if (session?.modelId) {
        return config.models.find((item) => item.id === session.modelId) ?? getActiveModel(config)
      }
      return getActiveModel(config)
    })()
    if (!model) return { suggestions: [] }

    let suggestions: string[] = []
    // 超时必须真正中断请求：只 reject 外层 Promise 会让那次 HTTP 调用继续跑到底，
    // 白白占用连接与额度（用户连发几轮就攒出一堆孤儿请求）。
    const controller = new AbortController()
    try {
      suggestions = await withTimeout(
        generateFollowUpSuggestionsWithModel(model, { ...request, question, answer }, controller.signal),
        FOLLOW_UP_SUGGEST_TIMEOUT_MS,
        '追问建议推断超时',
      )
    } catch (error) {
      controller.abort()
      // 网关繁忙 / 超时 / 401 都在这里收口：只留一行日志，界面什么都不显示。
      console.warn('[8-forge-ai] follow-up suggestion skipped:', errorText(error))
      return { suggestions: [] }
    }
    if (!suggestions.length) return { suggestions: [] }

    try {
      attachFollowUpSuggestions({ ...request, question, answer }, suggestions)
    } catch (error) {
      // 落盘失败不影响本次返回值：本次仍可渲染按钮，只是刷新后不再出现。
      console.warn('[8-forge-ai] follow-up suggestion not persisted:', errorText(error))
    }
    return { suggestions }
  },

  async locateBrowserDom(payload: AgentLocateBrowserDomPayload): Promise<AgentLocateBrowserDomResult> {
    const rootPath = payload.projectRoot.trim()
    if (!rootPath) throw new Error('项目路径不能为空')
    const rootStat = await stat(rootPath).catch(() => null)
    if (!rootStat?.isDirectory()) throw new Error('项目路径不是有效目录')

    const candidates = await collectDomSourceCandidates({ ...payload, projectRoot: rootPath })
    if (!candidates.length) throw new Error('项目源码中没有找到与当前 DOM 匹配的候选位置')

    const model = getActiveModel(loadAgentConfig())
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)
    const parsed = await withTimeout(
      locateDomSourceWithModel(model, payload, candidates),
      DOM_SOURCE_LOCATE_TIMEOUT_MS,
      '源码定位请求超时',
    ) as Partial<AgentLocateBrowserDomResult>
    const matchingCandidates = candidates.filter((item) => item.filePath === parsed.filePath)
    if (!matchingCandidates.length) throw new Error('AI 返回了不在候选范围内的文件')

    const parsedLine = Math.floor(Number(parsed.line))
    const candidate = matchingCandidates.find((item) => item.line === parsedLine)
      ?? matchingCandidates[0]
    if (!candidate) throw new Error('AI 未返回有效的候选位置')

    return {
      filePath: candidate.filePath,
      line: candidate.line,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 300) : undefined,
    }
  },

  async translateText(text: string): Promise<AgentTranslateTextResult> {
    const content = text.trim()
    if (!content) throw new Error(AgentErrors.MESSAGE_EMPTY)

    try {
      const translated = await translateTextWithBaidu(content)
      if (translated) return { text: translated, provider: 'baidu' }
    } catch {
    }

    const config = loadAgentConfig()
    const model = getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)
    const translated = await translateTextWithModel(model, content)
    if (!translated) throw new Error(AgentErrors.EMPTY_RESPONSE)
    return { text: translated, provider: 'ai' }
  },

  /**
   * 截图浮层任务：把一张截图交给当前激活模型，做「提取文字」或「AI翻译」。
   *
   * 两个任务**都走视觉模型**，不做「先 OCR 再调翻译接口」的两段式：截图里常有
   * 排版、表格、混排语种，先 OCR 成纯文本会先把版面信息丢掉；一步到位的
   * 多模态请求既省一次往返，也让译文能带上上下文。
   *
   * `provider` 恒为 `'ai'`：百度翻译接口只吃纯文本，接不了图，因此不参与此链路。
   * 这里保留该字段是为了与「AI 翻译」弹窗的返回结构一致，调用方无需分支判断。
   */
  async runScreenshotTask(
    task: AgentScreenshotTask,
    dataUrl: string,
    targetLanguage?: ScreenshotTargetLanguageId,
    onDelta?: (delta: string) => void,
  ): Promise<ScreenshotTaskResultPayload> {
    const { mimeType, base64 } = parseImageDataUrl(dataUrl)
    if (!base64) throw new Error(AgentErrors.SCREENSHOT_FAILED)

    const config = loadAgentConfig()
    const model = getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    // 复用附件那套视觉拼装：OpenAI 走 image_url、Anthropic 走 base64 source。
    // 这里包一个最小 ChatMessage，避免把「图片怎么塞进消息」实现两遍。
    const visionMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: '',
      createdAt: new Date().toISOString(),
      attachments: [{
        id: 'screenshot',
        kind: 'image',
        name: 'screenshot.png',
        mimeType,
        data: base64,
        // 图片体积按 base64 长度估算（真实字节数 = 长度 × 3/4）。
        // 这里的 size 只用于附件展示与体积校验，不参与视觉请求，因此估算足够。
        size: Math.floor(base64.length * 0.75),
      }],
    }

    /*
     * 目标语言由面板上的下拉框决定（默认简体中文，见 shared/agents/screenshot-languages.ts）。
     * 归一化放在主进程而不是渲染层：提示词里出现的语言名必须来自这份清单，
     * 否则「选了一个界面有、提示词没有的语言」会让译文方向随机漂移。
     *
     * `promptName === null` 就是「自动选择」：保留改造前的行为（中文就译英文、否则译简体中文），
     * 让「按内容判断方向」这个用法仍然可达，但不再是默认。
     */
    const targetLanguageName = resolveScreenshotTargetLanguage(targetLanguage).promptName
    const system = task === 'ocr'
      ? [
        'You are a precise OCR engine.',
        'Extract ALL text from the image exactly as it appears, preserving line breaks and reading order.',
        'Do not translate, summarize, explain, or add anything that is not in the image.',
        'Return only the extracted text.',
      ].join(' ')
      : [
        'You are a precise translation engine.',
        targetLanguageName
          ? `Read the text in the image and translate it into ${targetLanguageName}, regardless of the original language.`
          : 'Read the text in the image and translate it: if the text is mainly Chinese, translate it into English; otherwise translate it into Simplified Chinese.',
        'Preserve meaning, formatting, inline code, numbers, and proper nouns.',
        'Return only the translated text, with no explanations and no original text.',
      ].join(' ')

    const userContent = model.protocol === 'anthropic'
      ? buildAnthropicUserContent(visionMessage)
      : buildOpenAIUserContent(visionMessage)

    const publisher = createScreenshotStreamPublisher(task, onDelta)
    const text = await streamVisionCompletion(model, { system, userContent, maxTokens: 2400 }, publisher)
    const content = sanitizeScreenshotText(text, task)
    // 用截图专属错误码而不是通用 EMPTY_RESPONSE：浮层上的引导语不同
    //（「未能从截图里识别出内容」提示用户换一块区域，而不是「模型返回为空」）。
    if (!content) throw new Error(AgentErrors.SCREENSHOT_EMPTY_RESULT)
    return { task, text: content, provider: 'ai' }
  },

  /**
   * 划词翻译任务：与 `runScreenshotTask` 的翻译分支同一套提示词 / 流式 / 去壳，
   * 只是输入是**纯文本**而不是图像。
   *
   * ── 为什么不直接复用 AI 翻译弹窗那条 `translateText` ──────────────────────
   * 那条返回的是整段结果（非流式），而划词翻译的面板与截图共用一套打字机：
   * 若这里走非流式，用户在面板里会看到「翻译中…」然后整段文字突然出现，
   * 与截图翻译的观感不一致。因此这里保留流式，并把 `onDelta` 接到同一条进度通道上。
   *
   * ── 为什么只做翻译、不做「提取文字」 ──────────────────────────────────
   * 划词来源下选中的内容本来就是文本，再让模型「提取」一遍没有意义（而且模型可能
   * 顺手改写）。因此面板在划词模式下不提供那个按钮（见 ScreenshotOverlay 的模板）。
   */
  async runSelectionTask(
    text: string,
    targetLanguage?: ScreenshotTargetLanguageId,
    onDelta?: (delta: string) => void,
  ): Promise<ScreenshotTaskResultPayload> {
    const source = text.trim()
    if (!source) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const config = loadAgentConfig()
    const model = getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    /**
     * 目标语言归一化与截图链路同一处（shared/agents/screenshot-languages.ts）：
     * 提示词里出现的语言名必须来自那份清单，否则译文方向会随机漂移。
     */
    const targetLanguageName = resolveScreenshotTargetLanguage(targetLanguage).promptName
    const system = [
      'You are a precise translation engine.',
      targetLanguageName
        ? `Translate the user text into ${targetLanguageName}, regardless of the original language.`
        : 'Translate the user text: if the text is mainly Chinese, translate it into English; otherwise translate it into Simplified Chinese.',
      'Preserve meaning, formatting, inline code, numbers, and proper nouns.',
      'Return only the translated text, with no explanations and no original text.',
    ].join(' ')

    /**
     * 上限 4000 字与 AI 翻译弹窗（`translateTextWithModel`）保持一致：
     * 划词选中的通常是一两段，真超过这个量级时截断也比整条请求超时更可控。
     */
    const publisher = createScreenshotStreamPublisher('translate', onDelta)
    const result = await streamVisionCompletion(
      model,
      { system, userContent: source.slice(0, 4000), maxTokens: 2400 },
      publisher,
    )
    const content = sanitizeScreenshotText(result, 'translate')
    if (!content) throw new Error(AgentErrors.SCREENSHOT_EMPTY_RESULT)
    return { task: 'translate', text: content, provider: 'ai' }
  },

  /**
   * 临时问 AI（小卡片上的「问AI」标签页）。
   *
   * ── 与另外两个任务的差别 ──────────────────────────────────────────────
   * 输入的语义完全不同：`ocr` / `translate` 的输入是「要处理的材料」，模型的任务是对
   * 材料做固定变换；这里输入的是**用户自己的问题**，材料（原文 / 截图）只是附带上下文。
   * 因此提示词不给「只返回译文」这类约束 —— 那会把回答压成一句翻译。
   *
   * ── 为什么是一次性的（不落库、不进会话）────────────────────────────────
   * 需求明确「不记录本次任务，就是临时询问」。这条链路只走流式补全，不写 session、
   * 不写消息表、不建模型日志 —— 面板关掉之后这次问答就不存在了。这也意味着它天然
   * 没有多轮：`history` 不参与，每次点击发送都是一次全新的独立请求。
   *
   * ── 图与字可以同时存在 ────────────────────────────────────────────────
   * 划词来源下没有图（`dataUrl` 为空），截图来源下可能既有图又有用户补充的文字。
   * 两者都存在时按「图 + 文字」一起下发，而不是二选一：用户截了一张报错图，又问
   * 「这段报错怎么修」，图与问题缺一不可。
   *
   * ── 可以带多张图 ──────────────────────────────────────────────────────
   * `dataUrl` 是主图，`extraImages` 是第二张起的那些（问AI 页支持连续粘贴，
   * 不设张数上限，见下面 `images` 的说明）。判断「这次有没有图」看的是拼好的
   * 列表是否非空，而不是 `dataUrl` 是否有值 —— 只看主图会在「用户只贴了图、
   * 而这一轮没有本次截图」时把图全丢掉。
   */
  async runAskTask(
    question: string,
    dataUrl?: string,
    onDelta?: (delta: string) => void,
    extraImages?: string[],
    onActivity?: (tool: string) => void,
    /**
     * 用户点「停止」时中止整条问答（2026-10-23）。
     *
     * 由 IPC 层为每次 `runId` 建一个 controller 并传入（见 bridge/handlers/screenshot.ts）：
     * 中止要能穿透到 fetch、工具轮和正在跑的子进程，而不是只让界面以为停了。
     */
    signal?: AbortSignal,
  ): Promise<ScreenshotTaskResultPayload> {
    const prompt = question.trim()
    if (!prompt) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const config = loadAgentConfig()
    const model = getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    /**
     * `ask` 的发布器**不做开头去壳**（见 createScreenshotStreamPublisher 里 `task === 'ask'`
     * 的分支）：回答的第一句要立刻出现，而且回答本身可能就以代码块开头。
     */
    const publisher = createScreenshotStreamPublisher('ask', onDelta)

    /**
     * 图片按「主图 + 额外图」的顺序拼成附件列表。
     *
     * ── 为什么不止一张（需求 2026-10-23）──────────────────────────────────
     * 「可上传多张图片，不限制张数」。这里刻意**不**做数量截断：渲染层已经逐张压到
     * 长边 ≤1600 + JPEG（约 0.2MB / 张），真正的约束是模型侧的上下文预算；
     * 在网关那一侧收到 400 时用户至少能看见一条真实原因，而在这里静默丢掉第 N 张，
     * 用户只会得到一句「它好像没看后面几张图」这种无法排查的现象。
     *
     * 空的 / 解析不出 base64 的项直接跳过：粘贴进来的可能是一段 HTML 片段，
     * 声明成 image/* 但内容不是图（实测某些应用会这么干），不能让它变成一张空白附件。
     */
    const images = [dataUrl, ...(extraImages ?? [])]
      .map((item) => parseImageDataUrl(item))
      .filter((item) => Boolean(item.base64))
    let userContent: VisionUserContent = prompt
    if (images.length) {
      const visionMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: prompt,
        createdAt: new Date().toISOString(),
        attachments: images.map((item, index) => ({
          // id 必须唯一：主界面的附件渲染按 id 做 key，这里虽不落库，但同一个形状
          // 还是让下游（含未来的调试日志）一眼能区分「第几张」。
          id: images.length > 1 ? `screenshot-${index + 1}` : 'screenshot',
          kind: 'image',
          // 多图时带序号，便于模型在回答里指代「第 2 张」。
          name: images.length > 1 ? `screenshot-${index + 1}.png` : 'screenshot.png',
          mimeType: item.mimeType,
          data: item.base64,
          size: Math.floor(item.base64.length * 0.75),
        })),
      }
      userContent = model.protocol === 'anthropic'
        ? buildAnthropicUserContent(visionMessage)
        : buildOpenAIUserContent(visionMessage)
    }

    /**
     * 把系统时间贴到提问末尾（与主 Agent 链路同一套做法，见 buildAgentVolatileContext）。
     *
     * ── 为什么必须有它（2026-10-23 修复）────────────────────────────────────
     * 模型自己的知识有截止日期、也没有读取系统时钟的权限。此前这里只发了一句问题，
     * 于是「今天几号」得到的是「我无法获取当前日期（没有系统时间访问权限）」——
     * 对用户来说这就是一句废话。
     *
     * ── 为什么贴在 user 消息尾部而不是 system 里 ────────────────────────────
     * 与主链路同因（见 shared/agents/tools.ts 的说明）：供应商的 prompt cache 按前缀
     * 命中，system 里带秒级时间戳会让每次请求整个前缀都 miss。这里虽然不落库、也没有
     * 多轮缓存可复用，但保持同一套拼装方式，两处提示词的口径才不会有第二份实现。
     */
    const volatile = buildAgentVolatileContext()
    if (typeof userContent === 'string') {
      userContent = userContent ? `${userContent}\n\n---\n${volatile}` : volatile
    } else {
      userContent = [...userContent, { type: 'text', text: `---\n${volatile}` }] as VisionUserContent
    }

    /**
     * 工作区根目录：**当前用户的主目录**（等价 `cd ~`），不关联任何项目
     *（需求 2026-10-23；2026-10-26 从系统根目录改为主目录）。
     *
     * ── 为什么不取当前激活项目 ────────────────────────────────────────────
     * 上一版取 `getActiveProject().rootPath`，理由是「用户问『跑一下测试』时必须在
     * **他的项目**里跑」。但实际用起来这个假设是错的：卡片是全局快捷键（⌥F）入口，
     * 用户按下去的时候想问的往往是一件**与左侧选中的项目无关**的事（这段报错什么
     * 意思、这个 API 怎么用、今天几号）。把 cwd 绑到某个项目之后，同一个问题会随着
     * 「主界面停在哪个项目」得到不同答案，用户完全看不出原因；而且项目上下文还会
     * 顺带带上那个项目的 customPrompt 与长期记忆，等于让一次随手提问悄悄吃到了
     * 别的会话的记忆。
     *
     * ── 为什么仍然必须传一个具体的 root ────────────────────────────────────
     * 不能传空：`read_file` / `run_command` / `write_file` / `search_replace` 都按
     * 工作区根解析相对路径，传空会落到应用安装目录（见 project-context.ts 的
     * `shellDefaultCwd`），模型看到的是 Electron 的 asar 内部，回答会莫名其妙。
     * 传主目录有三个好处：
     *   1. 绝对路径照常可用（`/Users/xxx/...`），这是读文件、跑命令的主用法；
     *   2. 相对路径落在用户自己的文件里（`Documents/notes.md`），比 `/` 下的
     *      `Applications`/`System` 那类系统目录有意义；
     *   3. 相对路径不再有「隐式归属」，模型要么用绝对路径，要么在回答里问清楚，
     *      不会误以为自己正身处某个仓库。
     * 主目录同样不是任何项目的 rootPath，所以「不关联项目」这条不变。上一版取的是
     * 系统根目录（`/`），已改回主目录：`/` 下相对路径会是 `Applications`/`System`
     * 这类系统目录，模型更容易瞎猜路径；而且 `file-tools.ts` 的逃逸检查在 root 为 `/`
     * 时等于不生效（任何绝对路径都「在根之内」），读写面被放开到整个磁盘，而这张卡片
     * 没有审批 UI（按 full 信任执行），风险不对等。
     *
     * `ignoreProject: true` 是配套的：见 project-context.ts 里该选项的说明 ——
     * 它保证 customPrompt / memory 一定为空，不依赖「主目录恰好没有项目登记」这种
     * 巧合（用户完全可以把 `~` 本身添加成一个项目）。
     *
     * Skill 与 MCP 仍然走「全局」那一份：主目录不会命中项目，因此只会加载
     * 全局启用的 Skill 与全局 MCP server（项目级的自然缺席）—— 这正是不关联项目的
     * 含义，而不是把 Skill / MCP 整个关掉。
     */
    const workspaceRoot = ASK_WORKSPACE_ROOT

    /**
     * 系统提示词：**直接复用主 Agent 的那一套**（`buildAgentSystemPrompt`）。
     *
     * ── 为什么不再自己写一段短提示（2026-10-23 第二次修复）──────────────────
     * 上一版是手写的七八句「你很简短、有图就看图、要查就查」。问题不在内容，而在
     * **它没有带上任何内置工具 / Skill / MCP 的说明**：工具定义虽然已经放进请求的
     * `tools` 字段，但模型不知道当前有哪些 MCP 服务可用（`mcp_call_tool` 要怎么填
     * server/tool）、也不知道有哪些启用的 Skill、更不知道全局 Prompt 与项目自定义
     * Prompt 里写了什么规矩。于是它只能凭工具名猜 —— 表现就是「有工具却不会用」。
     *
     * 用户的要求是「把 ai-agent 内传给模型的各种内置工具、skill、mcp 等都同步作为参考，
     * 都需要」。这里就把主链路那份完全一样的 prompt 拿来用：内置工具清单（AGENT_SYSTEM_PROMPT
     * 的内容）、项目环境与路径、Skill 目录 + 命中的 Skill 正文、MCP 服务目录、全局 Prompt。
     *
     * ── 唯一被摘掉的是「项目级」那一部分（2026-10-23 需求）
     * 工作区是用户主目录、不关联项目（见上面 ASK_WORKSPACE_ROOT 的说明），因此
     * project 里的 customPrompt / memory 必然为空，buildAgentSystemPrompt 也就不会
     * 输出「Project Custom Prompt」「Project Long-term Memory」这两块。这不是漏了 ——
     * 项目自定义 Prompt 与长期记忆的语义就是「属于某个项目」，而这里不属于任何项目。
     * ignoreProject: true 把这一点变成显式保证，而不是靠「主目录恰好没有项目登记」。
     *
     * ── 为什么再加一段 ask 专属后缀 ────────────────────────────────────────
     * 主 prompt 描述的是「一个能跑任务的桌面助手」，而这里的场景是「用户随手问一句，
     * 可能带截图」。于是补几点场景说明：不归属任何项目（最容易误判的一条，模型看到
     * 一大串路径会默认自己在某个仓库里）、带图时以图为准、时间戳是真的、回答要短。
     * 这些写在主 prompt **之后**，作为本次会话的额外约定，不覆盖主 prompt 的规则。
     */
    const promptLocale: AgentPromptLocale = app.getLocale().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
    const projectContext = getAgentProjectContext(workspaceRoot, { ignoreProject: true })
    /**
     * MCP 工具目录：拿不到就不进 prompt（模型仍可用 `mcp_call_tool`，只是不知道有哪些服务）。
     *
     * ── 为什么要加超时 ──────────────────────────────────────────────────────
     * `listEnabledTools` 会真的去连每个 server 拉 `tools/list`（stdio 的还要拉起子进程）。
     * 主 Agent 链路不在乎这点开销（一轮对话本来就要跑来跑去），这里是「随手问一句」：
     * 用户在卡片里敲完回车就盯着看，等 3 秒还不出第一个字就是「坏掉了」。
     * 因此给它 2.5 秒预算 —— 超时只是**这份目录**缺席，问答照常进行，模型仍能从
     * 工具定义与 `mcp_call_tool` 的说明里知道该怎么做。
     */
    const mcpTools = await Promise.race([
      mcpService.listEnabledTools(workspaceRoot).catch(() => []),
      new Promise<never[]>((resolve) => setTimeout(() => resolve([]), ASK_MCP_CATALOG_TIMEOUT_MS)),
    ])
    const system = [
      buildAgentSystemPrompt({
        locale: promptLocale,
        platform: process.platform,
        project: projectContext,
        skillCatalog: loadEnabledSkillCatalog(workspaceRoot),
        // 命中的 Skill 正文按用户这一问去匹配（与主链路同一函数），
        // 于是「问AI」也能吃到 Skill 里写好的流程，而不是只知道有个同名目录。
        // 传用户主目录：`resolveProjectByRoot(home)` 不会命中任何项目，因此只会拿到
        // 全局启用的 Skill —— 正是「不关联项目」的意思，而不是把 Skill 整个关掉。
        skills: loadRelevantSkillSlices(workspaceRoot, prompt),
        globalPrompt: config.globalPrompt,
        customPrompt: projectContext.customPrompt,
        mcpTools,
        // 与主 Agent 同一份目录：问 AI 卡片里说「打开工作流 xxx」也能直接跑起来。
        workflows: listAgentWorkflowCatalog(),
        dataRecords: listAgentDataRecordCatalog(),
      }),
      '',
      '# This request',
      'You are answering a short, one-off question inside a 420px desktop card. Nothing from this exchange is stored in any conversation.',
      'This card is not bound to any project: the shell cwd above is the current user\'s home directory — not a repository, and not the filesystem root. Do not assume the user is inside a project, and do not look for project files unless the question gives an absolute path, a path relative to that home directory, or the user names one. The file tools resolve paths against that home directory and refuse to leave it, so for anything outside it use run_command instead. When a task genuinely needs a specific directory, use an absolute path or ask which one. `update_project_memory` is unavailable here for the same reason — never call it; if a fact is worth remembering, tell the user to save it in a project instead.',
      'The user may attach one or more screenshots as context; when images are present, base your answer on them and refer to them by order (1, 2, …) when needed.',
      "The current local date and time (the user's computer clock) is appended to the end of the question; treat it as authoritative. For any question about today, the date, the weekday, or the current time, answer directly from it — never claim you have no access to the system clock.",
      'Answer in the same language as the question unless asked otherwise.',
      'Be concise and concrete: skip greetings, do not restate the question, do not narrate tool calls, and do not close with an offer to do more unless asked.',
    ].join('\n')

    /*
     * 走带工具的流式循环（streamAskCompletion），而不是 streamVisionCompletion：
     * 后者不带 tools，「天气 / 新闻 / 帮我读下这个文件」这类问题就永远只能得到一句
     * 「我无法获取实时数据 / 我没有文件访问权限」。
     * 工具集与主 Agent 完全一致（见 ASK_OPENAI_TOOLS 的说明），工作区一并传下去，
     * 否则文件类工具会去应用安装目录里找文件。首轮正文在出现 tool_call 时会被丢掉
     * —— 避免界面上先闪一句「我查一下」。
     */
    const result = await streamAskCompletion(
      model,
      { system, userContent, maxTokens: 4096 },
      publisher,
      workspaceRoot,
      onActivity,
      signal,
    )
    const content = sanitizeScreenshotText(result, 'ask')
    /*
     * 空回答用通用的 EMPTY_RESPONSE 而不是截图专用的 SCREENSHOT_EMPTY_RESULT：
     * 后者的文案是「未能从截图里识别出内容」，而问AI 可能根本没带图（划词场景），
     * 让用户去看一句「识别不出内容」会把他引到错误的方向。
     */
    if (!content) throw new Error(AgentErrors.EMPTY_RESPONSE)
    return { task: 'ask', text: content, provider: 'ai' }
  },

  listCodeReviewRules() {
    return listCodeReviewRules()
  },

  createCodeReviewRule(draft: { name: string; content: string }) {
    return createCodeReviewRule(draft)
  },

  updateCodeReviewRule(id: string, draft: { name: string; content: string }) {
    return updateCodeReviewRule(id, draft)
  },

  deleteCodeReviewRule(id: string) {
    deleteCodeReviewRule(id)
  },

  listDataRecords() {
    return listDataRecords()
  },

  createDataRecord(draft: DataRecordDraft) {
    return createDataRecord(draft)
  },

  updateDataRecord(id: string, draft: DataRecordDraft) {
    return updateDataRecord(id, draft)
  },

  deleteDataRecord(id: string) {
    deleteDataRecord(id)
  },

  async listGitBranches(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    // 一次 worker 往返拿到「当前分支 + 远程分支 + 本地分支 + 推断基线」。
    // 旧实现拆成 4 次独立往返（各自 openRepository / spawn git），而所有 git 请求共用
    // 同一个 nodegit worker；模型长任务进行时这些往返会相互排队，导致分支初始化/刷新明显变慢。
    const result = await git.listBranchesWithBaseline(project.rootPath)
    return {
      current: result.current || 'current',
      branches: result.branches ?? [],
      localBranches: result.localBranches ?? [],
      baseline: result.baseline ?? '',
    }
  },

  /**
   * 分支栏展示专用：只取「当前分支 + 远程分支 + 本地分支」，不做基线推断（baseline 恒为空串）。
   *
   * 分支栏仅展示当前分支名与本地/远程分支列表，不需要派生基线；基线推断要额外遍历
   * 源分支的全部祖先，是这条链路上最慢的一步，会让分支栏长时间停在「未识别分支」。
   * 需要基线的 Git 控制面板与代码审查弹窗继续使用 listGitBranches。
   */
  async listGitBranchesQuick(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const result = await git.listBranchesQuick(project.rootPath)
    return {
      current: result.current || 'current',
      branches: result.branches ?? [],
      localBranches: result.localBranches ?? [],
      baseline: '',
    }
  },

  async resolveBranchBaseline(projectId: string, branch: string): Promise<string> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)
    const normalizedBranch = normalizeGitBranchName(branch)
    if (!normalizedBranch) return ''
    return git.resolveBranchBaseline(project.rootPath, normalizedBranch).catch(() => '')
  },

  async getCodeReviewScope(projectId: string, sourceBranch: string, targetBranch: string): Promise<AgentCodeReviewScope> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)
    const source = normalizeGitBranchName(sourceBranch)
    const target = normalizeGitBranchName(targetBranch)
    if (!source || !target) throw new Error('请选择源分支和目标分支')
    if (source === target) throw new Error('源分支和目标分支不能相同')
    return git.getCodeReviewScope(project.rootPath, source, target)
  },

  async getCodeReviewPreview(projectId: string, sourceBranch: string, targetBranch: string, scopeConfirmed = false): Promise<AgentCodeReviewPreview> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)
    const source = normalizeGitBranchName(sourceBranch)
    const target = normalizeGitBranchName(targetBranch)
    if (!source || !target) throw new Error('请选择源分支和目标分支')
    if (source === target) throw new Error('源分支和目标分支不能相同')

    pruneCodeReviewPreparations()
    const scope = await git.getCodeReviewScope(project.rootPath, source, target)
    if (!scope.allowed) throw new Error(`代码审查范围不可用：${scope.reasonCodes.join('、')}`)
    if (scope.requiresConfirmation && !scopeConfirmed) throw new Error('本次代码审查变更规模较大，请确认后继续')
    const preview = await git.getCodeReviewPreview(project.rootPath, source, target, true)
    const preparationId = preview.preparationId
    trimCodeReviewPreparations()
    codeReviewPreparations.set(preparationId, {
      projectId,
      sourceBranch: source,
      targetBranch: target,
      sourceOid: scope.sourceOid,
      targetOid: scope.targetOid,
      scope: { ...scope, level: scope.requiresConfirmation ? 'confirm' : 'safe' },
      preview: { ...preview, scope: { ...scope, level: scope.requiresConfirmation ? 'confirm' : 'safe' } },
      expiresAt: Date.now() + CODE_REVIEW_PREPARATION_TTL_MS,
    })
    return { ...preview, scope: { ...scope, level: scope.requiresConfirmation ? 'confirm' : 'safe' } }
  },

  async runCodeReview(projectId: string, options: AgentCodeReviewOptions): Promise<AgentCodeReviewResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const source = normalizeGitBranchName(options.sourceBranch)
    const target = normalizeGitBranchName(options.targetBranch)
    const rules = options.rules.trim()
    const locale: AgentCodeReviewLocale = options.locale === 'en' ? 'en' : 'zh-CN'
    const runId = options.runId?.trim() || crypto.randomUUID()
    if (!source || !target) throw new Error(codeReviewMessage(locale, '请选择源分支和目标分支', 'Select a source branch and a target branch.'))
    if (source === target) throw new Error(codeReviewMessage(locale, '源分支和目标分支不能相同', 'The source and target branches must be different.'))
    if (!rules) throw new Error(codeReviewMessage(locale, 'CR 规则不能为空', 'CR rules cannot be empty.'))
    if (rules.length > CODE_REVIEW_MAX_RULES_CHARS) throw new Error(codeReviewMessage(locale, 'CR 规则内容过大，请缩短后重试', 'CR rules are too large. Shorten them and retry.'))
    pruneCodeReviewPreparations()
    const preparationId = options.preparationId?.trim()
    const preparation = preparationId ? codeReviewPreparations.get(preparationId) : undefined
    if (!preparation || preparation.expiresAt <= Date.now()) {
      if (preparationId) codeReviewPreparations.delete(preparationId)
      throw new Error(codeReviewMessage(locale, '代码审查预览已失效，请重新检查分支', 'The code review preview expired. Check the branches again.'))
    }
    if (preparation.projectId !== projectId || preparation.sourceBranch !== source || preparation.targetBranch !== target) {
      throw new Error(codeReviewMessage(locale, '分支与已检查的代码审查范围不一致', 'The branches do not match the checked review scope.'))
    }
    if (preparation.scope.requiresConfirmation && !options.scopeConfirmed) {
      throw new Error(codeReviewMessage(locale, '本次代码审查变更规模较大，请确认后继续', 'This review is large. Confirm before continuing.'))
    }
    const controller = new AbortController()
    activeCodeReviewRequests.set(runId, { projectId, controller })
    const throwIfCodeReviewCancelled = () => {
      if (controller.signal.aborted) throw new Error(AgentErrors.ABORTED)
    }

    try {
      const currentScope = await this.getCodeReviewScope(projectId, source, target)
      throwIfCodeReviewCancelled()
      if (!currentScope.allowed) {
        throw new Error(codeReviewMessage(locale, `代码审查范围不可用：${currentScope.reasonCodes.join('、')}`, `The code review scope is blocked: ${currentScope.reasonCodes.join(', ')}`))
      }
      if (currentScope.sourceOid !== preparation.sourceOid || currentScope.targetOid !== preparation.targetOid) {
        codeReviewPreparations.delete(preparationId)
        throw new Error(codeReviewMessage(locale, '分支在检查后发生变化，请重新检查', 'A branch changed after the scope check. Check it again.'))
      }

      emitCodeReviewProgress(runId, projectId, 'status', {
        message: codeReviewMessage(locale, '正在准备代码审查…', 'Preparing code review…'),
      })
      const preview = preparation.preview
      throwIfCodeReviewCancelled()
      emitCodeReviewProgress(runId, projectId, 'status', {
        message: codeReviewMessage(
          locale,
          `已读取 ${preview.commits.length} 个 commits 和 ${preview.changes.length} 个文件变更`,
          `Read ${preview.commits.length} commits and ${preview.changes.length} file changes`,
        ),
      })

      const codeReviewGraphAvailable = await mcpService.isServerAvailable(
        'code-review-graph',
        project.rootPath,
        ['detect_changes_tool', 'get_impact_radius_tool', 'get_architecture_overview_tool'],
      )
      throwIfCodeReviewCancelled()
      const graphServer = codeReviewGraphAvailable ? 'code-review-graph' : 'codegraph'
      emitCodeReviewProgress(runId, projectId, 'status', {
        message: codeReviewGraphAvailable
          ? codeReviewMessage(locale, 'code-review-graph 已就绪，开始影响分析…', 'code-review-graph is ready. Starting impact analysis…')
          : codeReviewMessage(locale, 'code-review-graph 不可用，已降级使用 codegraph，开始影响分析…', 'code-review-graph is unavailable. Falling back to codegraph for impact analysis…'),
      })

      const changedFiles = preview.changes.map((change) => change.path).filter(Boolean)
      const graphTool = async (toolName: string, args: Record<string, unknown>) => {
        throwIfCodeReviewCancelled()
        emitCodeReviewProgress(runId, projectId, 'tool_started', {
          toolName,
          message: codeReviewMessage(locale, `正在调用 ${toolName}`, `Calling ${toolName}`),
        })
        try {
          const output = await mcpService.callTool({
            server: graphServer,
            tool: toolName,
            arguments: args,
            workspaceRoot: project.rootPath,
          })
          throwIfCodeReviewCancelled()
          emitCodeReviewProgress(runId, projectId, 'tool_finished', {
            toolName,
            message: codeReviewMessage(locale, `${graphServer}/${toolName} 已完成`, `${graphServer}/${toolName} completed`),
          })
          return output
        } catch (error) {
          if (controller.signal.aborted) throw new Error(AgentErrors.ABORTED)
          const message = codeReviewMessage(
            locale,
            `${graphServer} ${toolName} 失败：${error instanceof Error ? error.message : String(error)}`,
            `${graphServer} ${toolName} failed: ${error instanceof Error ? error.message : String(error)}`,
          )
          emitCodeReviewProgress(runId, projectId, 'tool_finished', { toolName, message })
          return message
        }
      }
      const graphContexts = codeReviewGraphAvailable
        ? await Promise.all([
            graphTool('detect_changes_tool', {
              base: target,
              changed_files: changedFiles,
              repo_root: project.rootPath,
              detail_level: 'standard',
            }),
            graphTool('get_impact_radius_tool', {
              base: target,
              changed_files: changedFiles,
              repo_root: project.rootPath,
              detail_level: 'standard',
            }),
            graphTool('get_architecture_overview_tool', {
              repo_root: project.rootPath,
              detail_level: 'minimal',
            }),
          ])
        : [await graphTool('codegraph_explore', {
            query: locale === 'en'
              ? [
                  'Analyze the impact radius, call paths, architecture, and potential risks of these Git changes for the current code review.',
                  `Target branch: ${target}`,
                  `Changed files: ${JSON.stringify(changedFiles)}`,
                  'Focus on source symbols, dependencies, and call paths directly related to these changes.',
                ].join('\n')
              : [
                  '为当前代码审查分析以下 Git 变更的影响范围、调用链、相关架构和潜在风险。',
                  `目标分支：${target}`,
                  `变更文件：${JSON.stringify(changedFiles)}`,
                  '请重点返回与这些变更直接相关的源码符号、依赖关系和调用路径。',
                ].join('\n'),
          })]
      throwIfCodeReviewCancelled()
      const graphResult = graphContexts.join('\n\n')
      const config = loadAgentConfig()
      const model = getActiveModel(config)
      if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)
      emitCodeReviewProgress(runId, projectId, 'status', {
        message: codeReviewMessage(locale, '影响分析完成，模型开始生成审查结论…', 'Impact analysis complete. The model is generating the review…'),
      })
      const reviewMarkdown = await withTimeout(
        generateCodeReviewMarkdown(
          model,
          preview,
          rules,
          graphResult,
          locale,
          controller.signal,
          (progress) => emitCodeReviewProgress(runId, projectId, progress.kind, { delta: progress.delta }),
          {
            sessionId: runId,
            userQuestion: codeReviewMessage(locale, `代码审查：${source} → ${target}`, `Code review: ${source} → ${target}`),
          },
        ),
        600_000,
        codeReviewMessage(locale, '代码审查超时', 'Code review timed out'),
      )

      throwIfCodeReviewCancelled()
      if (!reviewMarkdown) throw new Error(AgentErrors.EMPTY_RESPONSE)
      emitCodeReviewProgress(runId, projectId, 'status', {
        message: codeReviewMessage(locale, '代码审查已完成', 'Code review completed'),
      })
      return { ...preview, reviewMarkdown }
    } catch (error) {
      if (controller.signal.aborted) throw new Error(AgentErrors.ABORTED)
      throw error
    } finally {
      const active = activeCodeReviewRequests.get(runId)
      if (active?.controller === controller) activeCodeReviewRequests.delete(runId)
      if (preparationId) codeReviewPreparations.delete(preparationId)
    }
  },

  cancelCodeReview(projectId: string, options: AgentCodeReviewCancelOptions) {
    const runId = options.runId.trim()
    if (!runId) return
    const active = activeCodeReviewRequests.get(runId)
    if (!active || active.projectId !== projectId) return
    logModelManualAbort(runId)
    active.controller.abort(new Error(AgentErrors.ABORTED))
  },

  async listGitTreeProjects(): Promise<GitTreeProjectSummary[]> {
    const projects = listProjects()
    syncGitTreeProjects(projects)
    const summaries = await Promise.all(projects.map((project) => buildGitTreeProjectIsRepoSummary(project)))
    summaries.forEach((summary) => updateGitTreeRepoSummary(summary))
    return summaries
  },

  async checkGitTreeProject(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return { isRepo: await git.isGitRepository(project.rootPath).catch(() => false) }
  },

  /**
   * 编辑项目弹窗的入口判定：项目目录里「自己有没有 .git」。
   *
   * 与 checkGitTreeProject 的区别：那个走 libgit2 discover，父级目录是仓库时也为 true，
   * 适合「能否进入 Git 树」；这里只关心本目录是否自带 .git —— 有才能删、没有才需要配置。
   * 因此「配置git」与「删除git配置」两个入口严格互补，不会同时出现，也不会都消失。
   */
  async getProjectLocalGitState(
    projectId: string,
  ): Promise<{ hasLocalGit: boolean; isRepo: boolean }> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const hasLocalGit = await git.hasLocalGitMetadata(project.rootPath).catch(() => false)
    const isRepo = await git.isGitRepository(project.rootPath).catch(() => false)
    return { hasLocalGit, isRepo }
  },

  /**
   * 中止仍在执行的 git-tree 读取。
   * git-tree 面板切换项目时调用：让旧项目的 history / 分支 / 详情等读取立刻失败，
   * 不再占用 nodegit worker，也不会把旧项目数据回填到新项目。
   * 写入类操作（commit / push / pull / merge / stash 等）不受影响。
   */
  abortGitTreeRequests(projectId?: string): number {
    const rootPath = projectId ? getProject(projectId)?.rootPath : undefined
    try {
      return git.abortGitTreeRequests(rootPath)
    } catch {
      return 0
    }
  },

  /**
   * 结束仍在执行的拉取任务（拉取弹窗点「关闭」时调用）。
   * 与 abortGitTreeRequests 不同：只取消拉取本身，不影响其他 git 读取。
   */
  abortGitTreePull(projectId?: string): number {
    const rootPath = projectId ? getProject(projectId)?.rootPath : undefined
    try {
      return git.abortPullRemoteBranch(rootPath)
    } catch {
      return 0
    }
  },

  async getGitTreeCurrentBranch(projectId: string): Promise<GitTreeCurrentBranchResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath).catch(() => false)) return { currentBranch: '' }
    return { currentBranch: await git.currentBranch(project.rootPath).catch(() => '') }
  },

  async getGitTreeLocalBranches(projectId: string): Promise<GitTreeLocalBranchesResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath).catch(() => false)) return { localBranches: [] }
    const localBranches = await git.listBranches(project.rootPath, 'local').catch(() => [])
    return { localBranches, branches: buildGitBranchTree(localBranches) }
  },

  async getGitTreeRemoteBranches(projectId: string): Promise<GitTreeRemoteBranchesResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath).catch(() => false)) return { remoteBranches: [] }
    return { remoteBranches: await git.listBranches(project.rootPath, 'remote').catch(() => []) }
  },

  async getGitTreeBranchUpstream(projectId: string, branch: string): Promise<GitTreeBranchUpstreamResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath).catch(() => false)) {
      return { branch: '', upstream: '', ahead: 0, behind: 0 }
    }
    const normalizedBranch = normalizeGitBranchName(branch)
    if (!normalizedBranch) throw new Error('Branch is required')
    const divergence = await git.getUpstreamDivergence(project.rootPath, normalizedBranch)
      .catch(() => ({ upstream: '', ahead: 0, behind: 0 }))
    return { branch: normalizedBranch, ...divergence }
  },

  async getGitTreeAllBranchUpstreams(projectId: string, branches: string[]): Promise<GitTreeAllBranchUpstreamResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath).catch(() => false)) {
      return { items: [] }
    }
    const normalizedBranches = Array.from(new Set(
      (branches ?? []).map((item) => normalizeGitBranchName(item)).filter(Boolean),
    ))
    if (!normalizedBranches.length) return { items: [] }
    const items = await git.getAllBranchUpstreams(project.rootPath, normalizedBranches)
      .catch(() => [])
    return { items }
  },

  async setGitTreeBranchUpstream(projectId: string, options: GitTreeSetBranchUpstreamOptions): Promise<GitTreeSetBranchUpstreamResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)
    const branch = normalizeGitBranchName(options.branch)
    const upstream = normalizeGitBranchName(options.upstream)
    if (!branch) throw new Error('Branch is required')
    if (!upstream) throw new Error('Remote branch is required')

    await git.setUpstream(project.rootPath, branch, upstream)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      branch,
      upstream,
      message: `已将 ${branch} 跟踪到 ${upstream}`,
      summary,
    }
  },

  async getGitTreeCommitLog(projectId: string, commitHash?: string, page = 1): Promise<GitTreeCommitLogResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return { commits: [], selectedCommit: null, hasMore: false, nextPage: 1 }
    }
    const safePage = Math.max(1, Math.floor(Number(page) || 1))
    const maxCount = GIT_TREE_COMMIT_LOG_PAGE_SIZE + 1
    const skipCount = (safePage - 1) * GIT_TREE_COMMIT_LOG_PAGE_SIZE
    const selection = getGitTreeSelectionState(projectId)
    const requestedCommitHash = commitHash ?? selection?.selectedCommitHash ?? ''
    const pageRows = await git.getCommitLog(project.rootPath, maxCount, skipCount)
    const hasMore = pageRows.length > GIT_TREE_COMMIT_LOG_PAGE_SIZE
    const commits = takeGitTreeCommitPageRows(pageRows, GIT_TREE_COMMIT_LOG_PAGE_SIZE)
    const pageCommits = commits.filter((commit) => !commit.isGraphLine)
    const selectedCommit = pageCommits.find((commit) => commit.hash === requestedCommitHash || commit.shortHash === requestedCommitHash)
      ?? (safePage === 1 ? pageCommits[0] : null)
    if (selectedCommit?.hash) {
      saveGitTreeSelectionState(projectId, selectedCommit.hash, selection?.selectedFilePath ?? '')
    }
    return {
      commits,
      selectedCommit,
      hasMore,
      nextPage: hasMore ? safePage + 1 : safePage,
      hasMoreBefore: skipCount > 0,
      windowStartIndex: skipCount,
      windowEndIndex: skipCount + pageCommits.length,
    }
  },

  async getGitTreeCommitLogRange(projectId: string, startIndex: number, count: number): Promise<GitTreeCommitLogResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return { commits: [], selectedCommit: null, hasMore: false, nextPage: 1, hasMoreBefore: false, windowStartIndex: 0, windowEndIndex: 0 }
    }
    const result = await git.getCommitLogRange(project.rootPath, startIndex, count)
    return {
      commits: result.commits,
      selectedCommit: result.commits.find((commit) => !commit.isGraphLine) ?? null,
      hasMore: result.hasMore,
      nextPage: Math.max(1, Math.floor((result.windowEndIndex || 0) / GIT_TREE_COMMIT_LOG_PAGE_SIZE) + 1),
      hasMoreBefore: result.hasMoreBefore,
      windowStartIndex: result.windowStartIndex,
      windowEndIndex: result.windowEndIndex,
    }
  },

  async getGitTreeCommitLogAroundRef(projectId: string, refName: string, beforeCount = 100, afterCount = 100): Promise<GitTreeCommitLogResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return { commits: [], selectedCommit: null, hasMore: false, nextPage: 1, hasMoreBefore: false, windowStartIndex: 0, windowEndIndex: 0 }
    }
    const result = await git.getCommitLogAroundRef(project.rootPath, refName, beforeCount, afterCount)
    if (result.selectedCommit?.hash) {
      const selection = getGitTreeSelectionState(projectId)
      saveGitTreeSelectionState(projectId, result.selectedCommit.hash, selection?.selectedFilePath ?? '')
    }
    return {
      commits: result.commits,
      selectedCommit: result.selectedCommit,
      hasMore: result.hasMore,
      nextPage: Math.max(1, Math.floor((result.windowEndIndex || 0) / GIT_TREE_COMMIT_LOG_PAGE_SIZE) + 1),
      hasMoreBefore: result.hasMoreBefore,
      windowStartIndex: result.windowStartIndex,
      windowEndIndex: result.windowEndIndex,
    }
  },

  /**
   * 「两点筛查」：读取两个 commit 之间的历史区间。
   * 区间含两端点，并在两端各多带 bufferCount 条提交作为上下缓冲，
   * 让用户在结果上下继续滚动时不会立刻触底（与 history 的滚动分页衔接）。
   */
  async getGitTreeCommitLogBetween(projectId: string, fromRef: string, toRef: string, bufferCount = 50): Promise<GitTreeCommitLogResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return { commits: [], selectedCommit: null, hasMore: false, nextPage: 1, hasMoreBefore: false, windowStartIndex: 0, windowEndIndex: 0 }
    }
    const result = await git.getCommitLogBetween(project.rootPath, fromRef, toRef, bufferCount)
    if (result.selectedCommit?.hash) {
      const selection = getGitTreeSelectionState(projectId)
      saveGitTreeSelectionState(projectId, result.selectedCommit.hash, selection?.selectedFilePath ?? '')
    }
    return {
      commits: result.commits,
      selectedCommit: result.selectedCommit,
      hasMore: result.hasMore,
      nextPage: Math.max(1, Math.floor((result.windowEndIndex || 0) / GIT_TREE_COMMIT_LOG_PAGE_SIZE) + 1),
      hasMoreBefore: result.hasMoreBefore,
      windowStartIndex: result.windowStartIndex,
      windowEndIndex: result.windowEndIndex,
      fromResolvedHash: result.fromResolvedHash,
      toResolvedHash: result.toResolvedHash,
    }
  },

  async searchGitTreeCommits(projectId: string, options: GitTreeSearchOptions): Promise<GitTreeSearchResponse> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) return { results: [] }
    return git.searchGitTreeCommits(project.rootPath, options)
  },

  /**
   * 两点筛查选择器的 commit 检索：在完整历史里按关键字匹配，
   * 让选择器能选到当前 history 窗口之外的 commit。
   */
  async searchGitTreeCommitRefs(projectId: string, options: GitTreeCommitRefSearchOptions = {}): Promise<GitTreeSearchResponse> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) return { results: [] }
    const keyword = String(options.keyword || '').trim()
    const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit) || 40)))
    const maxCommits = Math.max(limit, Math.min(100000, Math.floor(Number(options.maxCommits) || 20000)))
    return git.searchCommitRefs(project.rootPath, keyword, limit, maxCommits)
  },

  async getGitTreeData(projectId: string, commitHash?: string, filePath?: string): Promise<GitTreeData> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    syncGitTreeProjects(listProjects())
    const repo = getGitTreeRepoByProjectId(projectId)
    if (repo) markGitTreeRepoOpened(repo.id)
    void commitHash
    void filePath

    const isRepo = await git.isGitRepository(project.rootPath)
    if (!isRepo) {
      return {
        projectId,
        rootPath: project.rootPath,
        currentBranch: '',
        localBranches: [],
        remoteBranches: [],
        branches: [],
        commits: [],
        statusItems: [],
        selectedCommit: null,
        selectedCommitFiles: [],
        selectedFilePatch: '',
        isRepo: false,
      }
    }

    // getGitTreeData 只做仓库可用性与基础数据初始化。
    // 分支、远端分支、提交日志分别由以下 4 个独立接口异步加载，避免一个慢命令阻塞整个 Git-tree 首屏：
    // - getGitTreeCurrentBranch
    // - getGitTreeLocalBranches
    // - getGitTreeRemoteBranches
    // - getGitTreeCommitLog
    return {
      projectId,
      rootPath: project.rootPath,
      currentBranch: '',
      localBranches: [],
      remoteBranches: [],
      branches: [],
      commits: [],
      statusItems: [],
      selectedCommit: null,
      selectedCommitFiles: [],
      selectedFilePatch: '',
      isRepo: true,
    }
  },



  async getGitTreeCommitDetail(projectId: string, commitHash: string, filePath?: string): Promise<GitTreeCommitDetail> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return {
        selectedCommit: null,
        selectedCommitFiles: [],
        selectedFilePatch: '',
        selectedFilePath: '',
      }
    }

    const selectedCommit = await resolveGitTreeCommit(project.rootPath, commitHash)
    if (!selectedCommit?.hash) {
      return {
        selectedCommit: null,
        selectedCommitFiles: [],
        selectedFilePatch: '',
        selectedFilePath: '',
      }
    }

    const selectedCommitFiles = await loadGitTreeCommitFiles(project.rootPath, selectedCommit)
    const selectedFilePath = filePath && selectedCommitFiles.some((item) => item.filePath === filePath)
      ? filePath
      : selectedCommitFiles[0]?.filePath || ''
    const selectedFilePatch = selectedFilePath
      ? await loadGitTreeFilePatch(project.rootPath, selectedCommit, selectedFilePath)
      : ''
    saveGitTreeSelectionState(projectId, selectedCommit.hash, selectedFilePath)

    return {
      selectedCommit,
      selectedCommitFiles,
      selectedFilePatch,
      selectedFilePath,
    }
  },

  async getGitTreeCommitMeta(projectId: string, commitHash: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const selectedCommit = await resolveGitTreeCommit(project.rootPath, commitHash)
    return { selectedCommit }
  },

  async getGitTreeCommitAnalysis(projectId: string, commitHash: string): Promise<GitTreeCommitAnalysis | null> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!(await git.isGitRepository(project.rootPath))) return null
    return git.analyzeGitTreeCommit(project.rootPath, commitHash)
  },

  async getGitTreeCommitFiles(projectId: string, commit: string) {
    const commitObj = JSON.parse(commit) as GitTreeCommit
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    // const selectedCommit = await resolveGitTreeCommit(project.rootPath, commitHash)
    if (!commitObj?.hash) return { selectedCommitFiles: [] }
    return { selectedCommitFiles: await loadGitTreeCommitFiles(project.rootPath, commitObj) }
  },

  async getGitTreeCommitSelectedFilePath(projectId: string, commitHash: string, filePath?: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const selectedCommit = await resolveGitTreeCommit(project.rootPath, commitHash)
    if (!selectedCommit?.hash) return { selectedFilePath: '' }
    const selectedCommitFiles = await loadGitTreeCommitFiles(project.rootPath, selectedCommit)
    const selectedFilePath = filePath && selectedCommitFiles.some((item) => item.filePath === filePath)
      ? filePath
      : selectedCommitFiles[0]?.filePath || ''
    saveGitTreeSelectionState(projectId, selectedCommit.hash, selectedFilePath)
    return { selectedFilePath }
  },

  async getGitTreeCommitPatch(projectId: string, commit: string, filePath?: string) {
    const commitObj = JSON.parse(commit) as GitTreeCommit
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!commitObj?.hash) return { selectedFilePatch: '' }

    const selectedCommit = await resolveGitTreeCommit(project.rootPath, commitObj.hash)
    if (!selectedCommit?.hash) return { selectedFilePatch: '' }

    const selectedCommitFiles = await loadGitTreeCommitFiles(project.rootPath, selectedCommit)
    let selectedFilePath = filePath || ''
    if (!selectedFilePath) {
      selectedFilePath = selectedCommitFiles[0]?.filePath || ''
    }
    if (!selectedFilePath) return { selectedFilePatch: '' }

    const selectedFileChange = selectedCommitFiles.find((item) => item.filePath === selectedFilePath)
    const selectedFilePatch = await loadGitTreeFilePatch(
      project.rootPath,
      selectedCommit,
      selectedFilePath,
      selectedFileChange,
    )
    saveGitTreeSelectionState(projectId, selectedCommit.hash, selectedFilePath)
    return { selectedFilePatch }
  },

  listGitTreeCommitMarks(projectId: string): GitTreeCommitMark[] {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return listGitTreeCommitMarks(projectId)
  },

  async createGitTreeCommitMark(projectId: string, commitHash: string, color: string, remark?: string): Promise<GitTreeCommitMark> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    // 用户可输入短 hash（如前 6-8 位）或完整 hash，统一解析成完整 hash 再存储，
    // 保证历史列表里按 commit.hash 精确匹配高亮颜色。
    const inputHash = (commitHash || '').trim()
    const resolvedHash = inputHash
      ? (await git.resolveCommitHash(project.rootPath, inputHash)) || inputHash
      : inputHash
    if (!resolvedHash) throw new Error('Commit hash is required')
    return createGitTreeCommitMark(projectId, resolvedHash, color, remark)
  },

  deleteGitTreeCommitMark(projectId: string, id: string): void {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    deleteGitTreeCommitMark(projectId, id)
  },

  async fetchGitTree(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const message = await git.fetchRemote(project.rootPath, 'origin')
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      ok: true,
      message: message || '抓取完成',
      summary,
    }
  },

  async pullGitTree(projectId: string, options: { remote: string; remoteBranch: string; localBranch: string }) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const remote = options.remote.trim() || 'origin'
    const remoteBranch = normalizeGitRemoteBranchName(options.remoteBranch, remote)
    const localBranch = normalizeGitBranchName(options.localBranch) || remoteBranch
    if (!remoteBranch) throw new Error('远程分支不能为空')

    const message = await git.pullRemoteBranch(project.rootPath, remote, remoteBranch, localBranch)

    const summary = await refreshGitTreeProjectSummary(project)
    return {
      remote,
      remoteBranch,
      localBranch,
      message: message || '拉取完成',
      summary,
    }
  },

  async pushGitTree(projectId: string, options: { remote: string; branches: { localBranch: string; remoteBranch?: string }[] }) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const remote = options.remote.trim() || 'origin'
    const refspecs = options.branches
      .map((item) => {
        const localBranch = normalizeGitBranchName(item.localBranch)
        if (!localBranch) return ''
        const remoteBranch = normalizeGitBranchName(item.remoteBranch ?? '') || localBranch
        return `refs/heads/${localBranch}:refs/heads/${remoteBranch}`
      })
      .filter(Boolean)
    if (!refspecs.length) throw new Error('请选择要推送的分支')

    const result = await pushBranchesAndTrack(project.rootPath, remote, options.branches)

    const summary = await refreshGitTreeProjectSummary(project)
    return {
      remote: result.remote,
      branches: result.refspecs,
      message: result.message || '推送完成',
      summary,
    }
  },

  async mergeGitTree(projectId: string, options: AgentGitMergeOptions): Promise<AgentGitMergeResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const sourceRef = normalizeGitBranchName(options.sourceRef ?? options.sourceBranch ?? '')
    if (!sourceRef) throw new Error('要合并的来源不能为空')

    const mergeResult = await git.mergeBranch(project.rootPath, sourceRef)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      sourceBranch: sourceRef,
      sourceRef,
      targetBranch: mergeResult.target,
      message: mergeResult.message || '合并完成',
      summary,
    }
  },

  async getGitTreeWorkspaceStatus(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const [statusResult, committer, mergeMessage] = await Promise.all([
      git.gitStatusPorcelain(project.rootPath),
      git.currentCommitter(project.rootPath).catch(() => null),
      git.readMergeMessage(project.rootPath).catch(() => ''),
    ])
    assertCommandSucceeded('git status', statusResult)
    const files = parseGitTreeWorkspaceStatus(statusResult.stdout)
    await Promise.all(files.map(async (file) => {
      file.isBinary = await git.isBinaryWorkspaceFile(project.rootPath, file.path).catch(() => false)
    }))
    const hasConflicts = files.some((file) => {
      const status = file.status.toUpperCase()
      return status.includes('U') || status === 'AA' || status === 'DD'
    })
    return {
      files,
      committer,
      mergeMessage: hasConflicts ? mergeMessage : '',
    }
  },

  async getGitTreeWorkspaceFilePatch(projectId: string, filePath: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedPath = filePath.trim()
    if (!normalizedPath) return { filePath: '', patch: '' }

    const statusResult = await git.gitStatusPorcelain(project.rootPath, [normalizedPath])
    assertCommandSucceeded('git status', statusResult)
    const statusLine = statusResult.stdout
      .split('\n')
      .map((line) => line.trimEnd())
      .find(Boolean) || ''
    const statusCode = statusLine.slice(0, 2)
    const isUntracked = statusCode === '??'
    if (await git.isBinaryWorkspaceFile(project.rootPath, normalizedPath).catch(() => false)) {
      return { filePath: normalizedPath, patch: '当前文件git无法diff' }
    }

    const patch = await git.getWorkspaceFilePatch(project.rootPath, normalizedPath, isUntracked)
    return { filePath: normalizedPath, patch }
  },

  async discardGitTreeWorkspaceFile(projectId: string, filePath: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedPath = filePath.trim()
    if (!normalizedPath) throw new Error('文件路径不能为空')

    await git.restoreWorkspaceFile(project.rootPath, normalizedPath)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      filePath: normalizedPath,
      message: '已丢弃文件修改',
      summary,
    }
  },

  async discardGitTreeWorkspaceHunk(projectId: string, options: GitTreeWorkspaceHunkDiscardOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedPath = options.filePath.trim()
    // 不能对 hunkPatch 整体 trim()：补丁末尾可能包含有意义的空白上下文行
    // （例如文件末尾的空行，diff 里表现为一行 " "）。trim() 会把它连同换行剥掉，
    // 使 hunk 实际行数与头部的 @@ -a,b +c,d @@ 计数不一致，git apply --reverse 报
    // “补丁在第 N 行损坏”。这里只规范化首尾换行，保留补丁内容本身。
    const hunkPatch = String(options.hunkPatch ?? '').replace(/^\n+|\n+$/g, '')
    if (!normalizedPath) throw new Error('文件路径不能为空')
    if (!hunkPatch) throw new Error('区块补丁不能为空')

    await git.reverseApplyWorkspacePatch(project.rootPath, hunkPatch)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      filePath: normalizedPath,
      message: '已丢弃区块修改',
      summary,
    }
  },

  async discardGitTreeAllWorkspaceChanges(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    await git.discardAllWorkspaceChanges(project.rootPath)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      filePath: '',
      message: '已放弃全部修改',
      summary,
    }
  },

  async removeGitTreeWorkspaceFile(projectId: string, filePath: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedPath = filePath.trim()
    if (!normalizedPath) throw new Error('文件路径不能为空')

    await git.removeWorkspaceFile(project.rootPath, normalizedPath)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      filePath: normalizedPath,
      message: '已移除文件',
      summary,
    }
  },

  async commitGitTreeWorkspace(projectId: string, options: GitTreeWorkspaceCommitOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const message = options.message.trim()
    if (!message) throw new Error('Commit message is required')
    const filePaths = Array.from(new Set((options.filePaths ?? []).map((item) => item.trim()).filter(Boolean)))
    if (!filePaths.length) throw new Error('请选择要提交的文件')

    const currentBranch = await git.currentBranch(project.rootPath)

    await git.resetIndex(project.rootPath)
    await git.addPaths(project.rootPath, filePaths)

    if (!await git.hasStagedChanges(project.rootPath)) throw new Error(AgentErrors.NO_GIT_CHANGES)

    const fullCommit = await git.createCommit(project.rootPath, message, options.amend === true)
    const commit = fullCommit.slice(0, 7)

    let pushed = false
    if (options.shouldPush) {
      const result = await pushBranchesAndTrack(project.rootPath, 'origin', [
        { localBranch: currentBranch, remoteBranch: currentBranch },
      ])
      void result
      pushed = true
    }

    const summary = await refreshGitTreeProjectSummary(project)
    return {
      commit,
      pushed,
      branch: currentBranch,
      summary,
      message: '提交完成',
    }
  },

  async listGitTreeStashes(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) return { stashes: [] }

    return { stashes: parseGitTreeStashList(await git.stashListPorcelain(project.rootPath)) }
  },

  async getGitTreeStashDetail(projectId: string, ref: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    if (!await git.isGitRepository(project.rootPath)) {
      return { stash: null, patch: '' }
    }
    const stashRef = functionGitTreeSafeStashRef(ref)
    const subject = await git.stashSubject(project.rootPath, stashRef)
    return {
      stash: parseSingleGitTreeStash(stashRef, subject),
      patch: await git.stashPatch(project.rootPath, stashRef),
    }
  },

  async createGitTreeStash(projectId: string, options: GitTreeStashCreateOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    await assertGitRepository(project.rootPath)

    const filePaths = Array.from(new Set((options.filePaths ?? []).map((item) => item.trim()).filter(Boolean)))
    if (!filePaths.length) throw new Error('请选择要贮藏的文件')
    const message = options.message?.trim() || 'cache'
    const before = await git.listStashes(project.rootPath)
    const stashHash = await git.createStash(project.rootPath, message, filePaths)
    const stashes = parseGitTreeStashList(await git.stashListPorcelain(project.rootPath))
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      stash: stashHash && before[0]?.hash !== stashHash ? (stashes[0] ?? null) : null,
      message: '贮藏完成',
      summary,
    }
  },

  async applyGitTreeStash(projectId: string, options: GitTreeStashApplyOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const stashRef = functionGitTreeSafeStashRef(options.ref)
    await git.applyStash(project.rootPath, stashRef, options.dropAfterApply === true)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      ref: stashRef,
      message: '应用贮藏完成',
      summary,
    }
  },

  async dropGitTreeStash(projectId: string, options: GitTreeStashDropOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const stashRef = functionGitTreeSafeStashRef(options.ref)
    await git.dropStash(project.rootPath, stashRef)
    const summary = await refreshGitTreeProjectSummary(project)
    return {
      ref: stashRef,
      message: '删除贮藏完成',
      summary,
    }
  },

  async checkGitBranchClean(projectId: string, branch: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedBranch = normalizeGitBranchName(branch)
    if (!normalizedBranch) throw new Error('Branch is required')

    const worktreePath = await git.worktreePathForBranch(project.rootPath, normalizedBranch)
    if (!worktreePath) return { branch: normalizedBranch, clean: true }

    const status = await git.gitStatusPorcelain(worktreePath)
    assertCommandSucceeded('git status', status)
    return { branch: normalizedBranch, clean: !status.stdout.trim() }
  },

  async switchGitBranch(projectId: string, branch: string, baseBranch?: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedBranch = normalizeGitBranchName(branch)
    if (!normalizedBranch) throw new Error('Branch is required')
    const normalizedBaseBranch = baseBranch ? normalizeGitBranchName(baseBranch) : ''
    const isRemoteTrackingBase = /^([^/]+)\/.+$/.test(normalizedBaseBranch)

    await git.switchBranch(project.rootPath, normalizedBranch, normalizedBaseBranch || undefined)

    if (normalizedBaseBranch && isRemoteTrackingBase) {
      await git.setUpstream(project.rootPath, normalizedBranch, normalizedBaseBranch)
    }

    return { branch: normalizedBranch }
  },

  async renameGitBranch(projectId: string, oldBranch: string, newBranch: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedOldBranch = normalizeGitBranchName(oldBranch)
    const normalizedNewBranch = normalizeGitBranchName(newBranch)
    if (!normalizedOldBranch) throw new Error('Old branch is required')
    if (!normalizedNewBranch) throw new Error('New branch is required')
    if (normalizedOldBranch === normalizedNewBranch) {
      return { branch: normalizedNewBranch, oldBranch: normalizedOldBranch }
    }

    if (await git.branchExists(project.rootPath, normalizedNewBranch)) {
      throw new Error(`Branch already exists: ${normalizedNewBranch}`)
    }

    await git.renameBranch(project.rootPath, normalizedOldBranch, normalizedNewBranch)

    return { branch: normalizedNewBranch, oldBranch: normalizedOldBranch }
  },

  async deleteGitBranch(projectId: string, options: AgentGitBranchDeleteOptions): Promise<AgentGitBranchDeleteResult> {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const normalizedBranch = normalizeGitBranchName(options.branch)
    if (!normalizedBranch) throw new Error('Branch is required')

    const remote = options.remote?.trim() || 'origin'
    const forceDelete = options.force !== false
    const deleteRemote = options.deleteRemote === true
    const remoteOnly = options.remoteOnly === true

    const currentBranch = await git.currentBranch(project.rootPath)
    const exists = !remoteOnly && await git.branchExists(project.rootPath, normalizedBranch)

    let deleted = false
    if (!remoteOnly && exists) {
      if (currentBranch === normalizedBranch) {
        if (!forceDelete) {
          throw new Error(`Cannot delete current branch: ${normalizedBranch}`)
        }
        await git.detachHead(project.rootPath)
      }

      await git.deleteBranch(project.rootPath, normalizedBranch, forceDelete)
      deleted = true
    } else if (!deleteRemote && !remoteOnly) {
      throw new Error(`Local branch not found: ${normalizedBranch}`)
    }

    let remoteDeleted = false
    if (deleteRemote && await git.remoteBranchExists(project.rootPath, remote, normalizedBranch)) {
      await git.deleteRemoteBranch(project.rootPath, remote, normalizedBranch)
      remoteDeleted = true
    }

    return { branch: normalizedBranch, deleted, remoteDeleted }
  },

  async commitGitChanges(projectId: string, options: AgentCommitGitChangesOptions) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const message = options.message.trim()
    if (!message) throw new Error('Commit message is required')

    await assertHasGitChanges(project.rootPath)

    const currentBranch = await git.currentBranch(project.rootPath)

    await git.addAll(project.rootPath)

    if (!await git.hasStagedChanges(project.rootPath)) throw new Error(AgentErrors.NO_GIT_CHANGES)

    const fullCommit = await git.createCommit(project.rootPath, message)
    const commit = fullCommit.slice(0, 7)

    let pushed = false
    let branch = currentBranch
    if (options.shouldPush) {
      const target = normalizePushTarget(options.branch ?? '', currentBranch)
      const result = await pushBranchesAndTrack(project.rootPath, target.remote, [
        {
          localBranch: currentBranch,
          remoteBranch: target.refspec.startsWith('HEAD:')
            ? target.refspec.slice(5)
            : target.refspec,
        },
      ])
      branch = result.branches[0]?.remoteBranch
        ? `${result.remote}/${result.branches[0].remoteBranch}`
        : target.branch
      pushed = true
    }

    return { commit, pushed, branch }
  },

  createChildSession(sessionId: string, title: string): AgentChildSession {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    const timestamp = now()
    const childSession: AgentChildSession = {
      id: crypto.randomUUID(),
      title: title.trim() || deriveTitle(session.messages, title),
      modelId: session.modelId,
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: [],
    }
    session.childSessions = [...(session.childSessions ?? []), childSession]
    session.updatedAt = timestamp
    saveSession(session)
    return childSession
  },

  renameChildSession(sessionId: string, childSessionId: string, title: string): AgentChildSession {
    const trimmed = title.trim()
    if (!trimmed) throw new Error(AgentErrors.SESSION_TITLE_EMPTY)
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    const childSession = session.childSessions?.find((item) => item.id === childSessionId)
    if (!childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    childSession.title = trimmed
    childSession.updatedAt = now()
    session.updatedAt = childSession.updatedAt
    saveSession(session)
    return childSession
  },

  deleteChildSession(sessionId: string, childSessionId: string) {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)
    const childSessions = session.childSessions ?? []
    if (!childSessions.some((item) => item.id === childSessionId)) {
      throw new Error(AgentErrors.SESSION_NOT_FOUND)
    }
    session.childSessions = childSessions.filter((item) => item.id !== childSessionId)
    session.updatedAt = now()
    activeRequests.get(childSessionId)?.abort()
    activeRequests.delete(childSessionId)
    turnBaselines.delete(childSessionId)
    sessionTrustDepths.delete(childSessionId)
    saveSession(session)
  },

  async sendChildSessionMessage(
    sessionId: string,
    childSessionId: string,
    payload: SendMessagePayload,
  ): Promise<AgentChildSession> {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const childSession = session.childSessions?.find((item) => item.id === childSessionId)
    if (!childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const project = getProject(session.projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const config = loadAgentConfig()
    const model = childSession.modelId
      ? config.models.find((item) => item.id === childSession.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const attachments = payload.attachments?.length ? payload.attachments : undefined
    if (!content && !attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)

    const userMessage = makeMessage('user', content, {
      attachments,
      slashChips: payload.slashChips?.length ? payload.slashChips : undefined,
    })
    childSession.messages.push(userMessage)
    childSession.updatedAt = now()
    session.updatedAt = childSession.updatedAt
    // 侧边栏子会话用户消息发送后立即持久化，避免模型未返回前切换会话导致丢失。
    saveChildSessionPreservingLatestSession(session, childSessionId, childSession)

    sessionTrustDepths.set(childSessionId, payload.trustDepth ?? getSessionTrustDepth(sessionId))
    startingRequests.add(childSessionId)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(childSessionId, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        childSessionId,
        model,
        childSession.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'side_chat',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      childSession.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      childSession.updatedAt = now()
      session.updatedAt = childSession.updatedAt

      saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
      return childSession
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        childSession.updatedAt = now()
        session.updatedAt = childSession.updatedAt
        saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
        throw e
      }
      childSession.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      childSession.updatedAt = now()
      session.updatedAt = childSession.updatedAt
      saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
      throw e
    } finally {
      startingRequests.delete(childSessionId)
      turnBaselines.delete(childSessionId)
    }
  },

  addOtherChildSession(session: any, sessionId: any) {
    const latestSession = loadSession(sessionId)
    if (!latestSession || !session) return

    const latestChildSessions = latestSession.childSessions ?? []
    session.childSessions = session.childSessions ?? []
    const oldSessionIds = new Set(session.childSessions.map((item: AgentChildSession) => item.id))

    latestChildSessions.forEach((item) => {
      if (!oldSessionIds.has(item.id)) {
        session.childSessions.push(item)
        oldSessionIds.add(item.id)
      }
    })
  },

  async editLastChildSessionMessage(
    sessionId: string,
    childSessionId: string,
    messageId: string,
    payload: SendMessagePayload,
  ): Promise<AgentChildSession> {
    const session = loadSession(sessionId)
    if (!session) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const childSession = session.childSessions?.find((item) => item.id === childSessionId)
    if (!childSession) throw new Error(AgentErrors.SESSION_NOT_FOUND)

    const project = getProject(session.projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)

    const config = loadAgentConfig()
    const model = childSession.modelId
      ? config.models.find((item) => item.id === childSession.modelId) ?? getActiveModel(config)
      : getActiveModel(config)
    if (!model) throw new Error(AgentErrors.NO_ACTIVE_MODEL)

    const content = payload.content.trim()
    const userMessage = replaceLastUserMessage(childSession.messages, messageId, content, payload.attachments, payload.slashChips)
    if (!content && !userMessage.attachments?.length) throw new Error(AgentErrors.MESSAGE_EMPTY)
    childSession.updatedAt = now()
    session.updatedAt = childSession.updatedAt
    saveChildSessionPreservingLatestSession(session, childSessionId, childSession)

    sessionTrustDepths.set(childSessionId, payload.trustDepth ?? getSessionTrustDepth(sessionId))
    startingRequests.add(childSessionId)
    const baseline = await snapshotWorkspaceFiles(project.rootPath)
    turnBaselines.set(childSessionId, { cwd: project.rootPath, baseline })

    try {
      const result = await runAgentTurnWithTimeoutRetry(
        childSessionId,
        model,
        childSession.messages,
        project.rootPath,
        payload.locale,
        getSessionTrustDepth,
        'side_chat',
      )
      const toolChanges = fileChangesFromToolRuns(result.toolRuns)
      const workspaceChanges = await collectTurnFileChanges(project.rootPath, baseline, result.touchedFilePaths)
      const fileChanges = workspaceChanges.length > 0 ? workspaceChanges : toolChanges
      childSession.messages.push(makeMessage('assistant', result.content, {
        reasoning: result.reasoning,
        toolRuns: result.toolRuns,
        fileChanges: fileChanges.length ? fileChanges : undefined,
        tokenUsage: result.tokenUsage,
        durationMs: result.durationMs,
        modelRounds: result.modelRounds,
        turnIntervention: result.turnIntervention,
      }))
      childSession.updatedAt = now()
      session.updatedAt = childSession.updatedAt

      saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
      return childSession
    } catch (e) {
      if (e instanceof Error && (e.message === MODEL_TURN_TIMEOUT_MESSAGE || e.message === AgentErrors.ABORTED)) {
        childSession.updatedAt = now()
        session.updatedAt = childSession.updatedAt
        saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
        throw e
      }
      childSession.messages.push(makeMessage('assistant', formatModelErrorMessage(e)))
      childSession.updatedAt = now()
      session.updatedAt = childSession.updatedAt
      saveChildSessionPreservingLatestSession(session, childSessionId, childSession)
      throw e
    } finally {
      startingRequests.delete(childSessionId)
      turnBaselines.delete(childSessionId)
    }
  },

  getTurnFileChanges(sessionId: string) {
    const ctx = turnBaselines.get(sessionId)
    if (!ctx) return Promise.resolve([])
    return collectTurnFileChanges(ctx.cwd, ctx.baseline)
  },

  abortMessage(sessionId: string) {
    logModelManualAbort(sessionId)
    const controller = activeRequests.get(sessionId)
    if (controller) {
      controller.abort(new Error(AgentErrors.ABORTED))
      return
    }
    if (startingRequests.has(sessionId)) {
      abortRequestedBeforeActive.add(sessionId)
    }
  },

  /**
   * 用户在本轮模型循环进行中追加一句提示词。
   *
   * 与 abortMessage 是两条完全不同的路：那里是把这一轮**作废**，这里是把新要求
   * **带进这一轮**。内容进入会话的投递箱（turn-injection），由模型循环在下一次
   * 发起请求前取走并追加成一条 user 消息 —— 已跑完的工具结果全部保留。
   *
   * 回执里的 `queued` 说明这一轮此刻是否真的还在跑：回合已经结束时不该让界面
   * 显示「已加入」，否则用户会以为模型看到了这句补充。
   */
  injectTurnSupplement(
    sessionId: string,
    text: string,
    images?: AgentMessageAttachment[],
  ): AgentTurnInjectionAck {
    const content = text.trim()
    /*
     * 允许「只贴了截图、没写字」：用户看到界面不对，直接截一段贴进来最省事，
     * 强制要求写字会把他推回去重新描述一遍。截图存在但一条都下发不出去
     * （占位符图片）时才算空。
     */
    const hasSendableImage = (images ?? []).some(
      (image) => image.kind === 'image' && isPersistedImageAttachment(image),
    )
    if (!content && !hasSendableImage) return { queued: false }
    if (!isSessionTurnRunning(sessionId)) return { queued: false }
    // 不可下发的图片由投递箱统一裁掉（见 turn-injection 的 sendableImages）。
    queueUserSupplement(sessionId, content, images)
    return { queued: true }
  },

  /**
   * 用户要求本轮立即结束：给下一次模型调用一条「收尾」指令，并且这一次不给工具，
   * 让模型直接返回结论而不是继续循环。
   */
  requestFinishTurn(sessionId: string): AgentTurnInjectionAck {
    if (!isSessionTurnRunning(sessionId)) return { queued: false }
    queueFinishNow(sessionId)
    /*
     * 若模型此刻正卡在 ask-me 上等作答，它不会去发下一次请求 ——「收尾」指令会一直
     * 等到卡片超时（10 分钟）才可能被读到。先把待答卡片以 dismissed 收掉，
     * 工具立刻返回、循环继续，下一次调用就能拿到收尾指令。
     * 用 dismissed 而非 abort：abort 会作废整轮，这里要的是「照常收尾」。
     */
    dismissPendingAsks(sessionId)
    return { queued: true }
  },

  hasActiveRequests() {
    return activeRequests.size > 0
  },

  /** 某个会话是否正在生成中（定时任务「追加到现有会话」前用于避免并发写入同一会话）。 */
  isSessionRunning(sessionId: string) {
    return activeRequests.has(sessionId) || startingRequests.has(sessionId)
  },

  /**
   * 是否存在「进行中的模型任务」——**全部项目**统一口径。
   *
   * 与 hasActiveRequests 分开而不合并：
   *  - hasActiveRequests 只统计已进入回合的主 / 子会话（窗口关闭确认用，多了会误弹确认）；
   *  - 这里额外把「已受理但尚未进入回合」的 startingRequests 与智能 CR 都算进来，
   *    两者都会真实占用模型，判定「全局是否空闲」时不能漏。
   *
   * 供「沉淀技术文档」完成后的跳转判定使用：只要任一项目还有模型在跑就不跳转。
   */
  hasRunningModelTask() {
    return activeRequests.size > 0 || startingRequests.size > 0 || activeCodeReviewRequests.size > 0
  },

  /**
   * 「清除缓存」模块：清理前的日志规模速览。
   *
   * 全部走毫秒级查询（小表 COUNT / 运行时日志表 MAX(rowid) / 文件 stat），
   * 用于在确认弹窗里直接告诉用户「要清掉多少日志、保留多少会话」，而不用等真正清理。
   */
  async getCacheClearSummary(): Promise<CacheClearLogsSummary> {
    const storage = readSessionStorageSummary()
    const modelLogRows = await countSqliteModelLogs()
    const logBytes = readSqliteModelLogStorageBytes() + readSessionLogStorageBytes()
    return {
      modelLogRows,
      events: storage.events,
      sessions: storage.sessions,
      childSessions: storage.childSessions,
      archivedSessions: storage.archivedSessions,
      archivedChildSessions: storage.archivedChildSessions,
      logBytes,
    }
  },

  /**
   * 「清除缓存」模块：清理后的残留规模，用于确认后台磁盘回收是否已完成。
   *
   * 清理接口会先返回（不阻塞界面），旧库文件的真实删除在后台进行；
   * 这里既报「还剩多少日志占用」，也报「是否仍有后台删除在进行」。
   */
  async getCacheClearResidual(): Promise<CacheClearLogsResidual> {
    const storage = readSessionStorageSummary()
    return {
      modelLogRows: countLoadedSqliteModelLogs(),
      events: storage.events,
      logBytes: readSqliteModelLogStorageBytes() + readSessionLogStorageBytes(),
      releasing: hasPendingSqliteRemovals(),
    }
  },

  /**
   * 后台删库收尾后的主动通知。
   *
   * 清理接口返回时界面已拿到「已释放 N GB」，但旧库文件的真实删除还在后台跑
   * （22G 实测约 0.1s）。这里在收尾后回读一次剩余占用并推给渲染层，
   * 让「已清空」与「磁盘已归还」两个状态都能被准确呈现，而不是停在中间态。
   */
  handleCacheClearDiskReleased() {
    const sender = cacheClearSender
    if (!sender || sender.isDestroyed()) return
    try {
      sender.send('agent:cache-clear-disk-released', {
        modelLogRows: countLoadedSqliteModelLogs(),
        events: readSessionStorageSummary().events,
        logBytes: readSqliteModelLogStorageBytes() + readSessionLogStorageBytes(),
        releasing: hasPendingSqliteRemovals(),
      } satisfies CacheClearLogsResidual)
    } catch (error) {
      console.warn('[agent-service] failed to notify cache clear disk release:', error)
    }
  },

  /**
   * 记录触发「清除缓存」的窗口：后台删库收尾后需要把最终状态回推给它。
   */
  setCacheClearSender(sender: Electron.WebContents) {
    cacheClearSender = sender
  },

  /**
   * 界面重新进入「清除缓存」时补一次进度通知。
   *
   * 后台删除可能在渲染层挂载 event listener 之前就已完成，导致状态一直停在
   * 「正在后台释放」。这里在用户下一次交互时补推一次当前真实状态。
   */
  notifyCacheClearDiskReleased(sender: Electron.WebContents) {
    if (hasPendingSqliteRemovals()) return
    cacheClearSender = sender
    agentService.handleCacheClearDiskReleased()
  },

  /**
   * 「清除缓存」模块：清空本地全部日志数据。
   *
   * 只清日志，且只清日志：
   *  - 模型调用日志（含 Token 用量统计与模型调用日志面板数据，同源 modelLogs 表）；
   *  - 运行时日志（agent_session_events：文本分片、工具调用、流水线阶段等运行过程记录）。
   *
   * 会话记录与归档记录属于用户数据，一律保留：
   * 会话 / 子会话都存在 agent_sessions / agent_child_sessions 表里，清理时把这两张表
   * 整表搬进新库文件，旧的日志库文件整体丢弃；换库前后各取一次
   * 「行数 + 结构指纹 + quick_check」快照比对，任何不一致都回滚到旧库，
   * 新库就位后校验通过才删除旧库。返回的 sessions / childSessions / archived* 是
   * 清理后从磁盘回读的真实数量，可直接作为「数据仍在」的凭证。
   *
   * 模型生成过程中禁止清理，避免写回脏数据。
   *
   * 性能（实测，22G 级 sessions.sqlite + 3.3G model-logs.sqlite）：
   *  - 重建库页大小 8192B、synchronous=OFF、256MB 缓存，把 GB 级保留数据的搬运压到秒级；
   *    22G 旧库的移除是「改名 + 后台删除」，调用方几乎不等待磁盘 IO；
   *  - 代价是两次结构指纹采集（实测各约 0.25s，库冷启动时首次约 1s），
   *    换来「会话与归档一条不少」的可验证保证——这是本模块的正确性底线，不做取舍。
   */
  async clearCacheLogs(): Promise<CacheClearLogsResult> {
    if (activeRequests.size > 0 || startingRequests.size > 0 || activeCodeReviewRequests.size > 0) {
      throw new Error('模型生成中，暂不可清除缓存')
    }

    const modelLogs = await clearAllSqliteModelLogs()
    const sessions = clearSessionRuntimeLogsImpl()

    return {
      modelLogRows: modelLogs.rows,
      events: sessions.events,
      sessions: sessions.sessions,
      childSessions: sessions.childSessions,
      archivedSessions: sessions.archivedSessions,
      archivedChildSessions: sessions.archivedChildSessions,
      reclaimedBytes: sessions.reclaimedBytes + modelLogs.reclaimedBytes,
      // 两个库各自走自己的清理路径：任一没能重建/删库，都算「未完全释放磁盘」。
      compacted: modelLogs.removed && sessions.compacted,
      pendingDiskRelease: !sessions.compacted || hasPendingSqliteRemovals(),
      pendingModelLogRelease: modelLogs.pendingDiskRelease && hasPendingModelLogDiskRelease(),
    }
  },

  setSessionTrustDepth(sessionId: string, trustDepth: AgentTrustDepth) {
    sessionTrustDepths.set(sessionId, trustDepth)
  },

  listSkills() {
    return listSkills()
  },

  getSkill(id: string) {
    return getSkill(id)
  },

  createSkill(payload: SkillCreatePayload) {
    return createSkill(payload)
  },

  updateSkill(payload: SkillUpdatePayload) {
    return updateSkill(payload)
  },

  /** 保存全局 Skill 的主入口路径（相对 skill 目录，空串 = 恢复默认 SKILL.md） */
  setSkillEntryPath(id: string, entryPath: string) {
    return updateSkillEntryPath(id, entryPath)
  },

  deleteSkill(id: string) {
    deleteSkill(id)
    // 目录没了，版本记录也一并清掉：否则下次重装会读到一个不属于当前内容的旧版本号，
    // 导致「已是最新」而实际刚装的是旧包。
    forgetSkillMarketVersion(id)
    const config = loadAgentConfig()
    const enabledSkillIds = (config.enabledSkillIds ?? []).filter((skillId) => skillId !== id)
    if (enabledSkillIds.length !== (config.enabledSkillIds ?? []).length) {
      saveAgentConfig({ ...config, enabledSkillIds })
    }
  },

  previewSkillPackage(filePath: string, projectId?: string): SkillPackagePreview {
    const scope = this.resolveSkillImportScope(projectId)
    return previewSkillPackageFromZip(filePath, scope)
  },

  importSkillPackage(filePath: string, projectId?: string): SkillImportResult {
    const scope = this.resolveSkillImportScope(projectId)
    return importSkillPackageFromZip(filePath, scope)
  },

  /**
   * 解析导入目标：不传 projectId 就是全局 `agents/skills`；
   * 传了就落到该项目的 `.agents/skills`（项目级导入，不动全局启用列表）。
   */
  resolveSkillImportScope(projectId?: string) {
    const id = projectId?.trim()
    if (!id) return { scope: 'global' as const }
    const project = getProject(id)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return { scope: 'project' as const, rootDir: getProjectSkillsDir(project.rootPath) }
  },

  getSkillsDir() {
    return getSkillsDirPath()
  },

  setEnabledSkills(skillIds: string[]) {
    const config = loadAgentConfig()
    const available = new Set(listSkills().map((skill) => skill.id))
    const enabledSkillIds = skillIds.filter((id) => available.has(id))
    const next = { ...config, enabledSkillIds }
    saveAgentConfig(next)
    return next
  },

  /* -------------------- 插件市场（技能） -------------------- */

  listSkillMarket() {
    return listSkillMarket()
  },

  installSkillMarketItem(id: string) {
    return installSkillMarketItemAsync(id)
  },

  upgradeSkillMarketItem(id: string) {
    return upgradeSkillMarketItemAsync(id)
  },

  setSkillMarketItemEnabled(id: string, enabled: boolean) {
    return setSkillMarketItemEnabled(id, enabled)
  },

  uninstallSkillMarketItem(id: string) {
    return uninstallSkillMarketItem(id)
  },

  /* -------------------- 插件市场（MCP） -------------------- */

  listMcpMarket() {
    return listMcpMarket()
  },

  installMcpMarketItem(id: string) {
    return installMcpMarketItemAsync(id)
  },

  uninstallMcpMarketItem(id: string) {
    return uninstallMcpMarketItem(id)
  },

  listMcpServers() {
    return mcpService.listServers()
  },

  getMcpConfigPath() {
    return mcpService.getConfigPath()
  },

  upsertMcpServer(payload: McpServerUpdatePayload) {
    return mcpService.upsertServer(payload)
  },

  deleteMcpServer(id: string) {
    mcpService.deleteServer(id)
  },

  setMcpServerDisabled(id: string, disabled: boolean) {
    return mcpService.setServerDisabled(id, disabled)
  },

  importMcpJson(text: string, options?: McpImportOptions) {
    return mcpService.importJson(text, options)
  },

  callMcpTool(payload: McpCallToolPayload) {
    return mcpService.callTool(payload)
  },

  listProjectMcpServers(projectId: string) {
    return mcpService.listProjectServers(projectId)
  },

  getProjectMcpConfigPath(projectId: string) {
    return mcpService.getProjectConfigPath(projectId)
  },

  upsertProjectMcpServer(projectId: string, payload: McpServerUpdatePayload) {
    return mcpService.upsertProjectServer(projectId, payload)
  },

  deleteProjectMcpServer(projectId: string, id: string) {
    mcpService.deleteProjectServer(projectId, id)
  },

  setProjectMcpServerDisabled(projectId: string, id: string, disabled: boolean) {
    return mcpService.setProjectServerDisabled(projectId, id, disabled)
  },

  importProjectMcpJson(projectId: string, text: string, options?: McpImportOptions) {
    return mcpService.importProjectJson(projectId, text, options)
  },

  listProjectSkills(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return listProjectSkills(project.rootPath)
  },

  getProjectSkill(projectId: string, id: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return getProjectSkill(project.rootPath, id)
  },

  getProjectSkillsDir(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return getProjectSkillsDir(project.rootPath)
  },

  /**
   * 打开项目的 Skill 目录（Finder）。
   *
   * 项目从没放过 Skill 时 `.agents/skills` 还不存在，这里先建出来再打开 ——
   * 否则 Finder 只会报「路径不存在」，用户还得自己去命令行建目录。
   * 只在用户**主动点击**目录标签时发生，不会在打开配置弹窗时就往用户仓库里塞目录。
   */
  ensureProjectSkillsDir(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const dir = getProjectSkillsDir(project.rootPath)
    mkdirSync(dir, { recursive: true })
    return dir
  },

  /**
   * 删除项目级 Skill：删目录 + 从该项目的启用列表里摘掉。
   *
   * 只碰项目自己的 `.agents/skills/<id>`，不涉及全局目录，也不改全局启用列表。
   */
  deleteProjectSkill(projectId: string, id: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    deleteProjectSkill(project.rootPath, id)

    const enabled = project.enabledSkillIds ?? []
    if (enabled.includes(id)) {
      setProjectEnabledSkills(projectId, enabled.filter((skillId) => skillId !== id))
    }
  },

  listProjectResources(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return listProjectResources(projectId)
  },

  getProjectResource(projectId: string, id: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return getProjectResource(projectId, id)
  },

  downloadProjectResource(projectId: string, id: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return downloadProjectResource(projectId, id)
  },

  copyProjectResource(projectId: string, id: string, targetDir: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return copyProjectResource(projectId, id, targetDir)
  },

  getProjectResourcesDir(projectId: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    listProjectResources(projectId)
    return getProjectResourcesDir(projectId)
  },

  createProjectResource(projectId: string, payload: ProjectResourceCreatePayload) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return createProjectResource(projectId, payload)
  },

  updateProjectResource(projectId: string, payload: ProjectResourceUpdatePayload) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return updateProjectResource(projectId, payload)
  },

  deleteProjectResource(projectId: string, id: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    deleteProjectResource(projectId, id)
  },

  setProjectEnabledSkills(projectId: string, skillIds: string[]) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    const available = new Set(listProjectSkills(project.rootPath).map((skill) => skill.id))
    const enabledSkillIds = skillIds.filter((id) => available.has(id))
    return setProjectEnabledSkills(projectId, enabledSkillIds)
  },

  setProjectCustomPrompt(projectId: string, customPrompt: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return setProjectCustomPrompt(projectId, customPrompt)
  },

  setProjectMemory(projectId: string, memory: string) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return setProjectMemory(projectId, memory)
  },

  setProjectCommonPrompts(projectId: string, commonPrompts: ProjectCommonPrompt[]) {
    const project = getProject(projectId)
    if (!project) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
    return setProjectCommonPrompts(projectId, commonPrompts)
  },
}

sendAgentMessage = agentService.sendMessage

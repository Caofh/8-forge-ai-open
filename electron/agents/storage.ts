import fs from 'node:fs'
import path from 'node:path'
import { AgentErrors } from '../../shared/agents/errors'
import { getAgentsDir } from '../app/paths'
import { invalidateCachedFile, readJsonFileCached } from './fs-cache'
import type {
  AgentConfig,
  LegacyAgentConfig,
  ModelProfile,
  AgentSession,
} from '../../shared/agents/types'
import {
  createModelProfile,
  DEFAULT_AGENT_CONFIG,
  DEFAULT_CORE_AGENT,
  DEFAULT_MODEL_CONTEXT_LENGTH,
  getActiveModel,
  normalizeCoreAgent,
} from '../../shared/agents/types'
import { getActiveProject, getProject } from './project-storage'
import {
  saveSession,
  loadSession,
  loadSessionSaveOverlay,
  loadChildSession,
  listSessions,
  listArchivedSessions,
  getArchivedSessionDetail,
  archiveSession,
  restoreArchivedSession,
  archiveChildSession,
  deleteSession,
  renameSession,
  moveSessionToProject,
  setSessionModel,
  createChildSession,
  renameChildSession,
  deleteChildSession,
} from './sql-DB/session-db'

const CONFIG_FILE = 'config.json'
const DEFAULT_SESSION_TITLE_KEY = 'agent.newChat'

function configPath() {
  return path.join(getAgentsDir(), CONFIG_FILE)
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}

function writeJson(file: string, data: unknown, pretty = true) {
  const text = pretty ? JSON.stringify(data, null, 2) : `${JSON.stringify(data)}\n`
  fs.writeFileSync(file, text, 'utf-8')
  invalidateCachedFile(file)
}

/**
 * 读取 agent 配置（带 stat 指纹缓存）。
 *
 * `loadAgentConfig()` 在每次组装 system prompt 时都会被调用（需要 globalPrompt /
 * enabledSkillIds），原先每一轮工具循环都要同步读盘 + JSON.parse 一次 config.json。
 *
 * 正确性前提：`migrateLegacyConfig` / `normalizeAgentConfig` 都会为 models 新建对象，
 * 因此调用方拿到的不是缓存里的引用，不会出现「谁改了配置把缓存写脏」的问题。
 */
function readConfigJson(file: string): Partial<AgentConfig> & LegacyAgentConfig {
  return readJsonFileCached<Partial<AgentConfig> & LegacyAgentConfig>(file, {})
}

function normalizeContextLength(value: unknown) {
  const numericValue = typeof value === 'number'
    ? value
    : typeof value === 'string'
      ? Number(value)
      : NaN
  return Number.isFinite(numericValue) && numericValue > 0
    ? Math.round(numericValue)
    : DEFAULT_MODEL_CONTEXT_LENGTH
}

function normalizeAgentConfig(raw: Partial<AgentConfig>): AgentConfig {
  const models = (raw.models ?? []).map((model) => ({
    ...createModelProfile(),
    ...model,
    id: model.id || crypto.randomUUID(),
    contextLength: normalizeContextLength(model.contextLength),
  }))

  if (!models.length) {
    return structuredClone(DEFAULT_AGENT_CONFIG)
  }

  const activeModelId = models.some((m) => m.id === raw.activeModelId)
    ? raw.activeModelId!
    : models[0].id

  const globalPrompt = raw.globalPrompt?.trim()
  const baiduSearchCookie = raw.baiduSearchCookie?.trim()
  const coreAgent = normalizeCoreAgent(raw.coreAgent) ?? DEFAULT_CORE_AGENT
  return {
    models,
    activeModelId,
    ...(globalPrompt ? { globalPrompt } : {}),
    enabledSkillIds: raw.enabledSkillIds ?? [],
    ...(baiduSearchCookie ? { baiduSearchCookie } : {}),
    /*
     * 追问建议开关：只在明确写 false 时才落盘。
     *
     * 这个函数是**重建**配置对象（不是合并），漏一个字段就等于静默丢弃用户设置 ——
     * 用户在设置里关掉它、保存後又自己打开，是最难自查的那类 bug。
     * 而「没写过」与「开启」语义相同，因此不必存 true，让旧配置文件保持原样。
     */
    ...(raw.followUpSuggestions === false ? { followUpSuggestions: false } : {}),
    coreAgent,
  }
}

function migrateLegacyConfig(raw: LegacyAgentConfig & Partial<AgentConfig>): AgentConfig {
  if (Array.isArray(raw.models)) {
    return normalizeAgentConfig(raw)
  }

  if (raw.baseUrl || raw.apiKey || raw.modelId || raw.protocol) {
    const id = crypto.randomUUID()
    return {
      models: [createModelProfile({
        id,
        name: raw.modelId?.trim() || 'Default',
        baseUrl: raw.baseUrl?.trim() || DEFAULT_AGENT_CONFIG.models[0].baseUrl,
        apiKey: raw.apiKey ?? '',
        modelId: raw.modelId?.trim() || DEFAULT_AGENT_CONFIG.models[0].modelId,
        protocol: raw.protocol ?? 'openai',
      })],
      activeModelId: id,
    }
  }

  return structuredClone(DEFAULT_AGENT_CONFIG)
}

export function loadAgentConfig(): AgentConfig {
  const raw = readConfigJson(configPath())
  const config = migrateLegacyConfig(raw)
  return { ...config, enabledSkillIds: config.enabledSkillIds ?? [] }
}

export function saveAgentConfig(config: AgentConfig) {
  writeJson(configPath(), normalizeAgentConfig(config))
}

export function loadActiveModel(): ModelProfile | null {
  return getActiveModel(loadAgentConfig())
}

export function createSession(projectId?: string, title = DEFAULT_SESSION_TITLE_KEY): AgentSession {
  const resolvedProjectId = projectId?.trim() || getActiveProject().id
  if (!getProject(resolvedProjectId)) throw new Error(AgentErrors.PROJECT_NOT_FOUND)
  const activeModel = getActiveModel(loadAgentConfig())

  const now = new Date().toISOString()
  const session: AgentSession = {
    id: crypto.randomUUID(),
    projectId: resolvedProjectId,
    modelId: activeModel?.id,
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
  }
  saveSession(session)
  return session
}

export {
  saveSession,
  loadSession,
  loadSessionSaveOverlay,
  loadChildSession,
  listSessions,
  listArchivedSessions,
  getArchivedSessionDetail,
  archiveSession,
  restoreArchivedSession,
  archiveChildSession,
  deleteSession,
  renameSession,
  moveSessionToProject,
  setSessionModel,
  createChildSession,
  renameChildSession,
  deleteChildSession,
}

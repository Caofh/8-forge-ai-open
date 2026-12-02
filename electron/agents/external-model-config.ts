import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AgentProtocol,
  ExternalModelConfigCandidate,
  ExternalModelConfigScanResult,
  ExternalModelConfigSourceScan,
} from '../../shared/agents/types'

const MAX_SCAN_DEPTH = 4
const MAX_SCAN_FILE_SIZE = 512 * 1024
const MAX_FILES_PER_SOURCE = 80

const SOURCES = [
  { id: 'codex', label: 'Codex', relativePath: '.codex' },
  { id: 'claude', label: 'Claude', relativePath: '.claude' },
  { id: 'cline', label: 'Cline', relativePath: '.cline' },
  { id: 'continue', label: 'Continue', relativePath: '.continue' },
  { id: 'gemini', label: 'Gemini', relativePath: '.gemini' },
  { id: 'ollama', label: 'Ollama', relativePath: '.ollama' },
  { id: 'openclaw', label: 'OpenClaw', relativePath: '.openclaw' },
  { id: 'uworkplus', label: 'UworkPlus', relativePath: 'UWORK-PLUS/.quickforge/config' },
]

const SKIP_DIR_NAMES = new Set([
  '.git',
  '.tmp',
  'attachments',
  'backups',
  'browser',
  'cache',
  'delivery-queue',
  'extensions',
  'file-history',
  'history',
  'logs',
  'media',
  'memory',
  'models',
  'node_modules',
  'projects',
  'sessions',
  'telemetry',
  'tmp',
])

const CONFIG_FILE_EXTENSIONS = new Set([
  '.env',
  '.json',
  '.jsonc',
  '.js',
  '.mjs',
  '.cjs',
  '.toml',
  '.ts',
  '.yaml',
  '.yml',
])

const CONFIG_NAME_HINTS = [
  'auth',
  'config',
  'env',
  'model',
  'openclaw',
  'provider',
  'secret',
  'setting',
]

type CandidateDraft = Omit<ExternalModelConfigCandidate, 'id'>

type TextMatches = {
  baseUrls: string[]
  apiKeys: string[]
  modelIds: string[]
  names: string[]
}

function sourcePath(relativePath: string) {
  return path.join(os.homedir(), relativePath)
}

function safeStat(filePath: string) {
  try {
    return fs.statSync(filePath)
  } catch {
    return null
  }
}

function isProbablyConfigFile(filePath: string) {
  const baseName = path.basename(filePath).toLowerCase()
  const ext = path.extname(baseName)
  if (CONFIG_FILE_EXTENSIONS.has(ext)) return true
  if (baseName.startsWith('.env')) return true
  return CONFIG_NAME_HINTS.some((hint) => baseName.includes(hint))
}

function listConfigFiles(root: string) {
  const files: string[] = []

  function walk(current: string, depth: number) {
    if (files.length >= MAX_FILES_PER_SOURCE || depth > MAX_SCAN_DEPTH) return

    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (files.length >= MAX_FILES_PER_SOURCE) return
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(entry.name)) walk(entryPath, depth + 1)
        continue
      }
      if (!entry.isFile() || !isProbablyConfigFile(entryPath)) continue
      const stat = safeStat(entryPath)
      if (!stat || stat.size <= 0 || stat.size > MAX_SCAN_FILE_SIZE) continue
      files.push(entryPath)
    }
  }

  const stat = safeStat(root)
  if (!stat) return files
  if (stat.isFile() && isProbablyConfigFile(root) && stat.size <= MAX_SCAN_FILE_SIZE) {
    return [root]
  }
  if (stat.isDirectory()) walk(root, 0)
  return files
}

function stripJsonComments(text: string) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function parseJsonLike(text: string): unknown | null {
  try {
    return JSON.parse(stripJsonComments(text))
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isUsefulSecret(value: string) {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('${') || trimmed.startsWith('env:')) return false
  if (/^(true|false|null|undefined)$/i.test(trimmed)) return false
  return trimmed.length >= 3
}

function normalizeUrl(value: string) {
  return value.trim().replace(/\/+$/, '')
}

function normalizeModelId(value: string) {
  return value.trim()
}

function keyCategory(key: string): 'baseUrl' | 'apiKey' | 'modelId' | 'name' | null {
  const normalized = key.toLowerCase().replace(/[-_\s.]/g, '')
  if (
    normalized === 'baseurl' ||
    normalized === 'apiurl' ||
    normalized === 'apiendpoint' ||
    normalized === 'apibase' ||
    normalized === 'apibaseurl' ||
    normalized === 'baseapiurl' ||
    normalized === 'endpoint'
  ) {
    return 'baseUrl'
  }
  if (
    normalized === 'apikey' ||
    normalized === 'authapikey' ||
    normalized === 'openaiapikey' ||
    normalized === 'anthropicapikey' ||
    normalized === 'geminiapikey' ||
    normalized === 'llmapikey'
  ) {
    return 'apiKey'
  }
  if (
    normalized === 'model' ||
    normalized === 'modelid' ||
    normalized === 'modelname' ||
    normalized === 'defaultmodel' ||
    normalized === 'chatmodel'
  ) {
    return 'modelId'
  }
  if (normalized === 'name' || normalized === 'title' || normalized === 'label') return 'name'
  return null
}

function valueToString(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function protocolFor(baseUrl: string, modelId: string, sourceId: string): AgentProtocol {
  const haystack = `${baseUrl} ${modelId} ${sourceId}`.toLowerCase()
  return haystack.includes('anthropic') || haystack.includes('claude') ? 'anthropic' : 'openai'
}

function protocolForProvider(providerId: string, providerConfig: Record<string, unknown>): AgentProtocol {
  const api = valueToString(providerConfig.api).toLowerCase()
  return providerId.toLowerCase().includes('anthropic') || api.includes('anthropic')
    ? 'anthropic'
    : 'openai'
}

function makeDraft(
  source: { id: string; label: string },
  filePath: string,
  baseUrl: string,
  apiKey: string,
  modelId: string,
  name = '',
  protocol?: AgentProtocol,
): CandidateDraft | null {
  const normalizedBaseUrl = normalizeUrl(baseUrl)
  const normalizedModelId = normalizeModelId(modelId)
  const normalizedApiKey = apiKey.trim()
  if (!normalizedBaseUrl || !normalizedModelId || !isUsefulSecret(normalizedApiKey)) return null
  if (!/^https?:\/\//i.test(normalizedBaseUrl)) return null

  return {
    source: source.label,
    sourcePath: filePath,
    name: name.trim() || `${source.label} ${normalizedModelId}`,
    baseUrl: normalizedBaseUrl,
    apiKey: normalizedApiKey,
    modelId: normalizedModelId,
    protocol: protocol ?? protocolFor(normalizedBaseUrl, normalizedModelId, source.id),
  }
}

function defaultOpenClawModelIds(modelConfig: unknown) {
  if (typeof modelConfig === 'string') return [modelConfig]
  if (Array.isArray(modelConfig)) {
    return modelConfig.filter((value): value is string => typeof value === 'string')
  }
  if (!isRecord(modelConfig)) return []

  const ordered = [modelConfig.primary, ...Object.values(modelConfig)]
  return unique(ordered.filter((value): value is string => typeof value === 'string'))
}

function providerModels(providerConfig: Record<string, unknown>) {
  const models = providerConfig.models
  if (!Array.isArray(models)) return []
  return models
    .map((model) => {
      if (typeof model === 'string') return model
      if (!isRecord(model)) return ''
      return valueToString(model.id) || valueToString(model.name)
    })
    .filter(Boolean)
}

function normalizeOpenClawModelForProvider(modelId: string, providerId: string) {
  const prefix = `${providerId}/`
  return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId
}

function providerHasOpenClawModel(
  modelId: string,
  providerId: string,
  providerConfig: Record<string, unknown>,
  defaultModels: Record<string, unknown>,
) {
  const normalized = normalizeOpenClawModelForProvider(modelId, providerId)
  if (providerModels(providerConfig).some((candidate) => candidate === normalized || candidate === modelId)) {
    return true
  }
  return Boolean(defaultModels[`${providerId}/${normalized}`] || defaultModels[modelId])
}

function collectOpenClawDefaults(
  parsed: unknown,
  source: { id: string; label: string },
  filePath: string,
  drafts: CandidateDraft[],
) {
  if (source.id !== 'openclaw' || path.basename(filePath) !== 'openclaw.json' || !isRecord(parsed)) return false

  const agents = isRecord(parsed.agents) ? parsed.agents : null
  const defaults = agents && isRecord(agents.defaults) ? agents.defaults : null
  const defaultModelIds = defaults ? defaultOpenClawModelIds(defaults.model) : []
  if (!defaultModelIds.length) return true

  const defaultModels = defaults && isRecord(defaults.models) ? defaults.models : {}
  const modelsConfig = isRecord(parsed.models) ? parsed.models : null
  const providers = modelsConfig && isRecord(modelsConfig.providers) ? modelsConfig.providers : {}

  for (const modelId of defaultModelIds) {
    for (const [providerId, rawProviderConfig] of Object.entries(providers)) {
      if (!isRecord(rawProviderConfig)) continue
      if (!providerHasOpenClawModel(modelId, providerId, rawProviderConfig, defaultModels)) continue
      const resolvedModelId = normalizeOpenClawModelForProvider(modelId, providerId)
      const draft = makeDraft(
        source,
        filePath,
        valueToString(rawProviderConfig.baseUrl),
        valueToString(rawProviderConfig.apiKey),
        resolvedModelId,
        `${source.label} ${resolvedModelId}`,
        protocolForProvider(providerId, rawProviderConfig),
      )
      if (draft) drafts.push(draft)
      break
    }
  }

  return true
}

function findStringValue(value: unknown, keys: string[]): string {
  if (!isRecord(value)) return ''
  for (const key of keys) {
    const direct = valueToString(value[key])
    if (direct) return direct
  }
  for (const child of Object.values(value)) {
    const nested = findStringValue(child, keys)
    if (nested) return nested
  }
  return ''
}

function parseCodexConfigToml(text: string) {
  let modelId = ''
  let modelProvider = ''
  let currentProvider = ''
  const providerBaseUrls = new Map<string, string>()

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const providerSection = line.match(/^\[model_providers\.([^\]]+)\]$/)
    if (providerSection) {
      currentProvider = providerSection[1]?.trim() ?? ''
      continue
    }
    if (line.startsWith('[')) {
      currentProvider = ''
      continue
    }

    const pair = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!pair) continue
    const key = pair[1]
    const rawValue = pair[2]
    if (!key || rawValue == null) continue
    const value = rawValue.trim().replace(/^['"]|['"]$/g, '')
    if (key === 'model') modelId = value
    else if (key === 'model_provider') modelProvider = value
    else if (currentProvider && key === 'base_url') providerBaseUrls.set(currentProvider, value)
  }

  return {
    modelId,
    modelProvider,
    baseUrl: providerBaseUrls.get(modelProvider) ?? [...providerBaseUrls.values()][0] ?? 'https://api.openai.com/v1',
  }
}

function collectCodexDefaults(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const authPath = path.join(root, 'auth.json')
  const configTomlPath = path.join(root, 'config.toml')
  const auth = readJsonFile(authPath)
  const apiKey = findStringValue(auth, ['OPENAI_API_KEY', 'apiKey', 'api_key'])
  if (!apiKey) return

  const configText = readTextFile(configTomlPath)
  const config = configText ? parseCodexConfigToml(configText) : null
  const modelId = config?.modelId || ''
  const baseUrl = config?.baseUrl || ''
  const draft = makeDraft(
    source,
    configText ? configTomlPath : authPath,
    baseUrl,
    apiKey,
    modelId,
    `${source.label} ${modelId}`,
    'openai',
  )
  if (draft) drafts.push(draft)
}

function collectClaudeSettings(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const settingsPath = path.join(root, 'settings.json')
  const settings = readJsonFile(settingsPath)
  if (!isRecord(settings)) return
  const env = isRecord(settings.env) ? settings.env : settings
  const baseUrl = valueToString(env.ANTHROPIC_BASE_URL)
  const apiKey = valueToString(env.ANTHROPIC_API_KEY)
  const modelEntries = [
    ['Opus', valueToString(env.ANTHROPIC_DEFAULT_OPUS_MODEL)],
    ['Sonnet', valueToString(env.ANTHROPIC_DEFAULT_SONNET_MODEL)],
    ['Haiku', valueToString(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]))

  for (const [label, modelId] of modelEntries) {
    const draft = makeDraft(
      source,
      settingsPath,
      baseUrl,
      apiKey,
      modelId,
      `${source.label} ${label} ${modelId}`,
      'anthropic',
    )
    if (draft) drafts.push(draft)
  }
}

function stripYamlComment(value: string) {
  return value.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '')
}

function parseContinueConfigYaml(text: string) {
  const models: Array<Record<string, string>> = []
  let inModels = false
  let current: Record<string, string> | null = null

  function setPair(raw: string, target: Record<string, string>) {
    const pair = raw.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/)
    if (!pair) return
    const key = pair[1]
    if (!key) return
    target[key] = stripYamlComment(pair[2] ?? '')
  }

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue
    if (/^models\s*:\s*$/.test(rawLine.trim())) {
      inModels = true
      continue
    }
    if (inModels && /^\S/.test(rawLine) && !rawLine.trim().startsWith('-')) break
    if (!inModels) continue

    const item = rawLine.match(/^\s*-\s*(.*)$/)
    if (item) {
      current = {}
      models.push(current)
      if (item[1]) setPair(item[1], current)
      continue
    }
    if (current) setPair(rawLine.trim(), current)
  }

  return models
}

function collectContinueConfig(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const configPath = path.join(root, 'config.yaml')
  const text = readTextFile(configPath)
  if (!text) return

  for (const model of parseContinueConfigYaml(text)) {
    const provider = (model.provider || '').toLowerCase()
    const protocol: AgentProtocol = provider.includes('anthropic') ? 'anthropic' : 'openai'
    const modelId = model.model || model.modelId || model.model_id || ''
    const baseUrl = model.apiBase || model.apiBaseUrl || model.baseUrl || model.base_url || ''
    const apiKey = model.apiKey || model.api_key || ''
    const draft = makeDraft(
      source,
      configPath,
      baseUrl,
      apiKey,
      modelId,
      model.name ? `${source.label} ${model.name}` : `${source.label} ${modelId}`,
      protocol,
    )
    if (draft) drafts.push(draft)
  }
}

function collectClineConfig(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const globalStatePath = path.join(root, 'data', 'globalState.json')
  const secretsPath = path.join(root, 'data', 'secrets.json')
  const globalState = readJsonFile(globalStatePath)
  const secrets = readJsonFile(secretsPath)
  if (!isRecord(globalState) || !isRecord(secrets)) return

  const mode = valueToString(globalState.mode) === 'plan' ? 'plan' : 'act'
  const provider = valueToString(globalState[`${mode}ModeApiProvider`]) || valueToString(globalState.actModeApiProvider)
  const normalizedProvider = provider.toLowerCase()
  const protocol: AgentProtocol = normalizedProvider.includes('anthropic') ? 'anthropic' : 'openai'
  const baseUrl = valueToString(globalState.openAiBaseUrl)
  const modelId =
    valueToString(globalState[`${mode}ModeOpenAiModelId`]) ||
    valueToString(globalState[`${mode}ModeClineModelId`]) ||
    valueToString(globalState.actModeOpenAiModelId) ||
    valueToString(globalState.planModeOpenAiModelId)
  const apiKey =
    valueToString(secrets.openAiApiKey) ||
    valueToString(secrets.apiKey) ||
    valueToString(secrets.openaiApiKey)

  const draft = makeDraft(
    source,
    globalStatePath,
    baseUrl,
    apiKey,
    modelId,
    `${source.label} ${modelId}`,
    protocol,
  )
  if (draft) drafts.push(draft)
}

function ollamaBaseUrl() {
  const rawHost = process.env.OLLAMA_HOST?.trim() || 'http://localhost:11434'
  const host = /^https?:\/\//i.test(rawHost) ? rawHost : `http://${rawHost}`
  return `${host.replace(/\/+$/, '')}/v1`
}

function baseUrlForOllamaModel(modelId: string) {
  return modelId.endsWith('-cloud') ? 'https://ollama.com/v1' : ollamaBaseUrl()
}

function ollamaModelIdFromManifestPath(manifestsDir: string, manifestPath: string) {
  const relative = path.relative(manifestsDir, manifestPath)
  const parts = relative.split(path.sep).filter(Boolean)
  if (parts.length >= 4) {
    const namespace = parts[1]
    const name = parts[2]
    const tag = parts.slice(3).join('-')
    if (!namespace || !name || !tag) return ''
    return namespace === 'library' ? `${name}:${tag}` : `${namespace}/${name}:${tag}`
  }
  if (parts.length >= 2) {
    const tag = parts.pop()
    const name = parts.pop()
    return name && tag ? `${name}:${tag}` : ''
  }
  return ''
}

function listOllamaManifestFiles(manifestsDir: string) {
  const files: string[] = []

  function walk(current: string) {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const entryPath = path.join(current, entry.name)
      if (entry.isDirectory()) walk(entryPath)
      else if (entry.isFile()) files.push(entryPath)
    }
  }

  walk(manifestsDir)
  return files
}

function collectOllamaConfig(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const manifestsDir = path.join(root, 'models', 'manifests')
  const modelIds = unique(
    listOllamaManifestFiles(manifestsDir)
      .map((manifestPath) => ollamaModelIdFromManifestPath(manifestsDir, manifestPath))
      .filter(Boolean),
  )

  for (const modelId of modelIds) {
    const draft = makeDraft(
      source,
      manifestsDir,
      baseUrlForOllamaModel(modelId),
      'ollama',
      modelId,
      `${source.label} ${modelId}`,
      'openai',
    )
    if (draft) drafts.push(draft)
  }
}

function protocolForUworkPlusProvider(provider: Record<string, unknown>): AgentProtocol {
  const type = valueToString(provider.type).toLowerCase()
  const api = valueToString(provider.api).toLowerCase()
  const baseUrl = valueToString(provider.baseUrl).toLowerCase()
  return type.includes('anthropic') || api.includes('anthropic') || baseUrl.includes('anthropic')
    ? 'anthropic'
    : 'openai'
}

function collectUworkPlusConfig(
  root: string,
  source: { id: string; label: string },
  drafts: CandidateDraft[],
) {
  const configPath = path.join(root, 'config.json')
  const config = readJsonFile(configPath)
  if (!isRecord(config)) return

  const providersRoot = isRecord(config.providers) ? config.providers : null
  const customProviders = providersRoot && isRecord(providersRoot.customProviders)
    ? providersRoot.customProviders
    : {}
  const credentials = isRecord(config.credentials) ? config.credentials : null
  const providerKeys = credentials && isRecord(credentials.providerKeys) ? credentials.providerKeys : {}

  for (const provider of Object.values(customProviders)) {
    if (!isRecord(provider)) continue
    const providerName = valueToString(provider.name)
    const providerBaseUrl = valueToString(provider.baseUrl)
    const providerApiKey =
      valueToString(provider.apiKey) ||
      valueToString(providerKeys[providerName])
    const protocol = protocolForUworkPlusProvider(provider)
    const models = Array.isArray(provider.models) ? provider.models : []

    for (const model of models) {
      if (!isRecord(model)) continue
      const modelId = valueToString(model.id) || valueToString(model.name)
      const modelBaseUrl = valueToString(model.baseUrl) || providerBaseUrl
      const modelProvider = valueToString(model.provider)
      const apiKey = providerApiKey || valueToString(providerKeys[modelProvider])
      const draft = makeDraft(
        source,
        configPath,
        modelBaseUrl,
        apiKey,
        modelId,
        `${source.label} ${valueToString(model.name) || modelId}`,
        protocol,
      )
      if (draft) drafts.push(draft)
    }
  }
}

function readJsonFile(filePath: string): unknown | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch {
    return null
  }
}

function readTextFile(filePath: string) {
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch {
    return ''
  }
}

function collectFromObject(
  value: unknown,
  source: { id: string; label: string },
  filePath: string,
  drafts: CandidateDraft[],
) {
  if (Array.isArray(value)) {
    for (const item of value) collectFromObject(item, source, filePath, drafts)
    return
  }
  if (!isRecord(value)) return

  const matches: TextMatches = { baseUrls: [], apiKeys: [], modelIds: [], names: [] }
  for (const [key, raw] of Object.entries(value)) {
    const category = keyCategory(key)
    const stringValue = valueToString(raw)
    if (category && stringValue) {
      if (category === 'baseUrl') matches.baseUrls.push(stringValue)
      else if (category === 'apiKey') matches.apiKeys.push(stringValue)
      else if (category === 'modelId') matches.modelIds.push(stringValue)
      else matches.names.push(stringValue)
    }
  }

  for (const baseUrl of matches.baseUrls) {
    for (const apiKey of matches.apiKeys) {
      for (const modelId of matches.modelIds) {
        const draft = makeDraft(source, filePath, baseUrl, apiKey, modelId, matches.names[0])
        if (draft) drafts.push(draft)
      }
    }
  }

  for (const child of Object.values(value)) {
    collectFromObject(child, source, filePath, drafts)
  }
}

function unique(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function regexMatches(text: string, patterns: RegExp[]) {
  const values: string[] = []
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = match[2]?.trim() || match[1]?.trim()
      if (value) values.push(value)
    }
  }
  return unique(values)
}

function collectFromText(
  text: string,
  source: { id: string; label: string },
  filePath: string,
  drafts: CandidateDraft[],
) {
  const baseUrls = regexMatches(text, [
    /(?:baseUrl|baseURL|base_url|apiBase|api_base|apiBaseUrl|apiEndpoint|endpoint)\s*[:=]\s*['"]([^'"]+)['"]/g,
    /(?:OPENAI|ANTHROPIC|GEMINI|LLM|MODEL)_(?:BASE_URL|API_BASE|API_URL|ENDPOINT)\s*=\s*['"]?([^'"\n]+)['"]?/g,
  ])
  const apiKeys = regexMatches(text, [
    /(?:apiKey|api_key|openaiApiKey|anthropicApiKey|geminiApiKey|llmApiKey)\s*[:=]\s*['"]([^'"]+)['"]/g,
    /(?:OPENAI|ANTHROPIC|GEMINI|LLM|MODEL)_API_KEY\s*=\s*['"]?([^'"\n]+)['"]?/g,
  ])
  const modelIds = regexMatches(text, [
    /(?:modelId|model_id|modelName|defaultModel|chatModel|model)\s*[:=]\s*['"]([^'"]+)['"]/g,
    /(?:OPENAI|ANTHROPIC|GEMINI|LLM|MODEL)_(?:MODEL|MODEL_ID|CHAT_MODEL)\s*=\s*['"]?([^'"\n]+)['"]?/g,
  ])

  if (!baseUrls.length || !apiKeys.length || !modelIds.length) return

  const cappedBaseUrls = baseUrls.slice(0, 8)
  const cappedApiKeys = apiKeys.slice(0, 8)
  const cappedModelIds = modelIds.slice(0, 16)
  for (const baseUrl of cappedBaseUrls) {
    for (const apiKey of cappedApiKeys) {
      for (const modelId of cappedModelIds) {
        const draft = makeDraft(source, filePath, baseUrl, apiKey, modelId)
        if (draft) drafts.push(draft)
      }
    }
  }
}

function candidateKey(candidate: Pick<ExternalModelConfigCandidate, 'baseUrl' | 'modelId' | 'protocol'>) {
  return [
    candidate.protocol,
    normalizeUrl(candidate.baseUrl).toLowerCase(),
    normalizeModelId(candidate.modelId),
  ].join('\u0000')
}

function apiKeyPriority(candidate: Pick<ExternalModelConfigCandidate, 'apiKey'>) {
  const apiKey = candidate.apiKey.trim().toLowerCase()
  return apiKey === 'ollama' || apiKey === 'dummy' || apiKey === 'none' ? 0 : 1
}

function shouldReplaceDraft(existing: CandidateDraft, next: CandidateDraft) {
  const existingPriority = apiKeyPriority(existing)
  const nextPriority = apiKeyPriority(next)
  if (existingPriority !== nextPriority) return nextPriority > existingPriority
  return next.sourcePath.length < existing.sourcePath.length
}

function dedupeDrafts(drafts: CandidateDraft[]) {
  const byKey = new Map<string, CandidateDraft>()
  for (const draft of drafts) {
    const key = candidateKey(draft)
    const existing = byKey.get(key)
    if (!existing || shouldReplaceDraft(existing, draft)) byKey.set(key, draft)
  }
  return [...byKey.values()].map((draft) => ({ ...draft, id: crypto.randomUUID() }))
}

function scanSource(source: { id: string; label: string; relativePath: string }) {
  const root = sourcePath(source.relativePath)
  const exists = Boolean(safeStat(root))
  const drafts: CandidateDraft[] = []

  if (exists) {
    if (source.id === 'codex') {
      collectCodexDefaults(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    if (source.id === 'claude') {
      collectClaudeSettings(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    if (source.id === 'cline') {
      collectClineConfig(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    if (source.id === 'continue') {
      collectContinueConfig(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    if (source.id === 'ollama') {
      collectOllamaConfig(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    if (source.id === 'uworkplus') {
      collectUworkPlusConfig(root, source, drafts)
      const candidates = dedupeDrafts(drafts)
      return {
        scan: {
          id: source.id,
          label: source.label,
          path: root,
          exists,
          candidateCount: candidates.length,
        },
        candidates,
      }
    }

    for (const filePath of listConfigFiles(root)) {
      if (source.id === 'openclaw' && path.basename(filePath) !== 'openclaw.json') continue
      let text = ''
      try {
        text = fs.readFileSync(filePath, 'utf-8')
      } catch {
        continue
      }
      const parsed = parseJsonLike(text)
      if (collectOpenClawDefaults(parsed, source, filePath, drafts)) continue
      if (parsed !== null) collectFromObject(parsed, source, filePath, drafts)
      collectFromText(text, source, filePath, drafts)
    }
  }

  const candidates = dedupeDrafts(drafts)
  const scan: ExternalModelConfigSourceScan = {
    id: source.id,
    label: source.label,
    path: root,
    exists,
    candidateCount: candidates.length,
  }
  return { scan, candidates }
}

export function hasCompleteModelConfig(config: { models: Array<{ baseUrl?: string; apiKey?: string; modelId?: string }> }) {
  return config.models.some(
    (model) => model.baseUrl?.trim() && model.apiKey?.trim() && model.modelId?.trim(),
  )
}

export function scanExternalModelConfigs(): ExternalModelConfigScanResult {
  const sources: ExternalModelConfigSourceScan[] = []
  const candidates: ExternalModelConfigCandidate[] = []

  for (const source of SOURCES) {
    const result = scanSource(source)
    sources.push(result.scan)
    candidates.push(...result.candidates)
  }

  const deduped = dedupeDrafts(candidates)
  return {
    sources,
    candidates: deduped,
  }
}

export function dedupeModelProfiles<T extends { baseUrl: string; apiKey: string; modelId: string; protocol: AgentProtocol }>(models: T[]) {
  const byKey = new Map<string, T>()
  for (const model of models) {
    const key = candidateKey(model)
    const existing = byKey.get(key)
    if (!existing || apiKeyPriority(model) > apiKeyPriority(existing)) byKey.set(key, model)
  }
  return [...byKey.values()]
}

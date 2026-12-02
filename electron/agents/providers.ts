import { AgentErrors } from '../../shared/agents/errors'
import type { AgentTrustDepth, ChatMessage, ChatResult, ModelProfile } from '../../shared/agents/types'
import type { AgentModelLogContext, AgentRuntimeHooks } from '../../shared/agents/runtime-hooks'
import type { AgentPromptLocale } from '../../shared/agents/tools'
import { chatAnthropicWithTools } from './anthropic-agent'
import { chatOpenAIWithTools } from './openai-agent'

export async function chatWithModel(
  model: ModelProfile,
  messages: ChatMessage[],
  signal?: AbortSignal,
  workspaceRoot?: string,
  runtime?: AgentRuntimeHooks,
  locale?: AgentPromptLocale,
  resolveTrustDepth?: () => AgentTrustDepth,
  logContext?: AgentModelLogContext,
): Promise<ChatResult> {
  if (!model.baseUrl.trim()) throw new Error(AgentErrors.BASE_URL_REQUIRED)
  if (!model.apiKey.trim()) throw new Error(AgentErrors.API_KEY_REQUIRED)
  if (!model.modelId.trim()) throw new Error(AgentErrors.MODEL_ID_REQUIRED)

  switch (model.protocol) {
    case 'openai':
      return chatOpenAIWithTools(model, messages, signal, workspaceRoot, runtime, locale, resolveTrustDepth, logContext)
    case 'anthropic':
      return chatAnthropicWithTools(model, messages, signal, workspaceRoot, runtime, locale, resolveTrustDepth, logContext)
    default:
      throw new Error(`${AgentErrors.UNSUPPORTED_PROTOCOL}:${model.protocol}`)
  }
}

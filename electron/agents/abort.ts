import { AgentErrors } from '../../shared/agents/errors'

export function isAbortError(e: unknown): boolean {
  if (e instanceof Error && e.name === 'AbortError') return true
  if (e instanceof Error && e.message === AgentErrors.ABORTED) return true
  return false
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(AgentErrors.ABORTED)
}

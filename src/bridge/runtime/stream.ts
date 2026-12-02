import { ref, shallowRef } from 'vue'
import type { RuntimeEvent } from '@shared/runtime/events'
import { bridgeClient } from '../client'
import { mapRuntimeEventToDelta } from './mapper'

export interface ThreadStreamState {
  liveReasoning: string
  liveContent: string
  lastSeq: number
  activeTurnId: string | null
}

export function createThreadStreamState(): ThreadStreamState {
  return {
    liveReasoning: '',
    liveContent: '',
    lastSeq: 0,
    activeTurnId: null,
  }
}

export function applyRuntimeEvent(
  state: ThreadStreamState,
  event: RuntimeEvent,
  activeThreadId: string | null,
): boolean {
  if (event.threadId !== activeThreadId) return false
  if (event.seq <= state.lastSeq) return false

  state.lastSeq = event.seq

  if (event.kind === 'turn_started' && event.turnId) {
    state.activeTurnId = event.turnId
    state.liveReasoning = ''
    state.liveContent = ''
    return true
  }

  if (event.kind === 'turn_failed' || event.kind === 'turn_aborted') {
    state.activeTurnId = null
    state.liveReasoning = ''
    state.liveContent = ''
    return true
  }

  const delta = mapRuntimeEventToDelta(event)
  if (!delta) return false

  if (delta.kind === 'agent_reasoning') {
    state.liveReasoning += delta.text
  } else {
    state.liveContent += delta.text
  }
  return true
}

export function useThreadRuntimeStream(getActiveThreadId: () => string | null) {
  const streamState = shallowRef<ThreadStreamState>(createThreadStreamState())
  let unsubscribe: (() => void) | undefined

  function resetStream() {
    streamState.value = createThreadStreamState()
  }

  async function catchUp(threadId: string) {
    const sinceSeq = streamState.value.lastSeq
    const events = await bridgeClient.invoke('agent:load-runtime-events', threadId, sinceSeq)
    let changed = false
    const next = { ...streamState.value }
    for (const event of events) {
      if (applyRuntimeEvent(next, event, threadId)) changed = true
    }
    if (changed) streamState.value = next
  }

  function subscribe() {
    unsubscribe?.()
    unsubscribe = bridgeClient.on('agent:runtime-event', (event) => {
      const next = { ...streamState.value }
      const threadId = getActiveThreadId()
      if (applyRuntimeEvent(next, event, threadId)) {
        streamState.value = next
      }
    })
  }

  function dispose() {
    unsubscribe?.()
    unsubscribe = undefined
  }

  return {
    streamState,
    resetStream,
    catchUp,
    subscribe,
    dispose,
  }
}

/** 轻量 ref 包装，供 AgentPanel 直接使用 */
export function useLiveStreamRefs() {
  const liveReasoning = ref('')
  const liveContent = ref('')
  const lastSeq = ref(0)
  const activeTurnId = ref<string | null>(null)

  function reset() {
    liveReasoning.value = ''
    liveContent.value = ''
    activeTurnId.value = null
  }

  function applyEvent(event: RuntimeEvent, threadId: string | null) {
    if (!threadId || event.threadId !== threadId) return
    if (event.seq <= lastSeq.value) return
    lastSeq.value = event.seq

    if (event.kind === 'turn_started' && event.turnId) {
      activeTurnId.value = event.turnId
      liveReasoning.value = ''
      liveContent.value = ''
      return
    }

    if (event.kind === 'turn_failed' || event.kind === 'turn_aborted') {
      activeTurnId.value = null
      liveReasoning.value = ''
      liveContent.value = ''
      return
    }

    const delta = mapRuntimeEventToDelta(event)
    if (!delta) return
    if (delta.kind === 'agent_reasoning') {
      liveReasoning.value += delta.text
    } else {
      liveContent.value += delta.text
    }
  }

  return { liveReasoning, liveContent, lastSeq, activeTurnId, reset, applyEvent }
}

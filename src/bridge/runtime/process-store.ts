import { computed, ref } from 'vue'
import type { RuntimeEvent } from '@shared/runtime/events'
import type { ChatMessage } from '@shared/agents/types'
import { mapRuntimeEventToDelta } from './mapper'
import type { ProcessBlock } from './process-types'

function flushLiveReasoning(blocks: ProcessBlock[], liveReasoning: string): string {
  const trimmed = liveReasoning.trim()
  if (trimmed) {
    blocks.push({ kind: 'reasoning', id: `r-${Date.now()}-${blocks.length}`, text: trimmed })
  }
  return ''
}

function toolStatusFromOutput(output: string): Extract<ProcessBlock, { kind: 'tool' }>['status'] {
  const raw = output.trimStart()
  if (/^Error:\s*Tool execution denied/i.test(raw)) return 'denied'
  if (/^Error:/i.test(raw)) return 'error'
  return 'success'
}

export function blocksFromMessage(msg: ChatMessage): ProcessBlock[] {
  if (msg.role !== 'assistant') return []
  const blocks: ProcessBlock[] = []
  if (msg.reasoning?.trim()) {
    blocks.push({ kind: 'reasoning', id: `${msg.id}-reasoning`, text: msg.reasoning })
  }
  for (const [idx, run] of (msg.toolRuns ?? []).entries()) {
    blocks.push({
      kind: 'tool',
      id: `${msg.id}-tool-${idx}`,
      name: run.name,
      input: run.input,
      output: run.output,
      status: toolStatusFromOutput(run.output),
    })
  }
  return blocks
}

export function countProcessSteps(blocks: ProcessBlock[], liveReasoning: string): number {
  return blocks.length + (liveReasoning.trim() ? 1 : 0)
}

export function useProcessStream() {
  const processBlocks = ref<ProcessBlock[]>([])
  const liveReasoning = ref('')
  const liveContent = ref('')
  const modelRound = ref(0)
  const modelRoundMax = ref(0)
  const lastSeq = ref(0)
  const activeTurnId = ref<string | null>(null)

  /**
   * 过程块「就地修改」的版本号。
   *
   * displayBlocks 只读 processBlocks 数组本身（`[...processBlocks.value]`），
   * 并不读取单个 block 的属性，因此像 tool_call_finished 里 `block.output = ...`
   * 这类就地赋值不会让 displayBlocks 失效。
   * 之前靠调用方 watch 的 `deep: true` 深度遍历才发现这种变化；
   * 去掉 deep 后，用这个自增计数把「块内容变了」这件事显式暴露给调用方，
   * 代价只是一次整数比较，不再需要遍历整棵过程块。
   */
  const revision = ref(0)

  const displayBlocks = computed(() => {
    const list = [...processBlocks.value]
    if (liveReasoning.value.trim()) {
      list.push({ kind: 'reasoning', id: 'live-reasoning', text: liveReasoning.value })
    }
    return list
  })

  const stepCount = computed(() => countProcessSteps(processBlocks.value, liveReasoning.value))

  function reset() {
    processBlocks.value = []
    liveReasoning.value = ''
    liveContent.value = ''
    modelRound.value = 0
    modelRoundMax.value = 0
    lastSeq.value = 0
    activeTurnId.value = null
  }

  function applyEvent(event: RuntimeEvent, threadId: string | null) {
    if (!threadId || event.threadId !== threadId) return
    if (event.seq <= lastSeq.value) return
    lastSeq.value = event.seq

    if (event.kind === 'turn_started' && event.turnId) {
      activeTurnId.value = event.turnId
      processBlocks.value = []
      liveReasoning.value = ''
      liveContent.value = ''
      modelRound.value = 0
      modelRoundMax.value = 0
      return
    }

    if (event.kind === 'turn_failed' || event.kind === 'turn_aborted') {
      activeTurnId.value = null
      // 最终轮失败时，不把之前各轮的 Planning/reasoning 继续当作答案展示。
      processBlocks.value = []
      liveReasoning.value = ''
      liveContent.value = ''
      return
    }

    if (event.kind === 'pipeline_stage') {
      const detail = event.detail ?? {}
      const message = typeof detail.message === 'string' ? detail.message.trim() : ''
      const stage = String(detail.stage ?? '')
      if (stage === 'model_round_started') {
        const round = Number(detail.round)
        const maxRounds = Number(detail.maxRounds)
        modelRound.value = Number.isFinite(round) && round > 0 ? round : modelRound.value
        modelRoundMax.value = Number.isFinite(maxRounds) && maxRounds > 0 ? maxRounds : modelRoundMax.value
      }
      if (message && (
        stage === 'model_turn_timeout_retry_scheduled'
        || stage === 'model_turn_error_retry_scheduled'
        || stage === 'retrying_model_turn'
      )) {
        liveContent.value = message
      }
      return
    }

    if (event.kind === 'tool_call_started') {
      liveReasoning.value = flushLiveReasoning(processBlocks.value, liveReasoning.value)
      const detail = event.detail ?? {}
      processBlocks.value.push({
        kind: 'tool',
        id: event.itemId ?? `tool-${event.seq}`,
        name: String(detail.toolName ?? 'tool'),
        input: String(detail.toolInput ?? ''),
        status: 'running',
      })
      return
    }

    if (event.kind === 'tool_call_finished') {
      const detail = event.detail ?? {}
      const toolId = event.itemId
      const block = processBlocks.value.find(
        (b) => b.kind === 'tool' && b.id === toolId,
      )
      if (block && block.kind === 'tool') {
        const output = String(detail.toolOutput ?? '')
        block.output = output
        block.status = toolStatusFromOutput(output)
        // 就地修改不会让 displayBlocks 失效，显式通知调用方（见上方 revision 注释）。
        revision.value += 1
      }
      return
    }

    if (event.kind === 'approval_resolved') {
      const detail = event.detail ?? {}
      if (detail.approved !== false) return
      const toolId = event.itemId
      const existing = processBlocks.value.find(
        (b) => b.kind === 'tool' && b.id === toolId,
      )
      if (existing && existing.kind === 'tool') {
        existing.status = 'denied'
        existing.output = 'Error: Tool execution denied by user approval settings.'
        // 同 tool_call_finished：就地修改需显式触发调用方刷新。
        revision.value += 1
        return
      }
      processBlocks.value.push({
        kind: 'tool',
        id: toolId ?? `approval-${event.seq}`,
        name: String(detail.toolName ?? 'tool'),
        input: String(detail.toolInput ?? ''),
        output: 'Error: Tool execution denied by user approval settings.',
        status: 'denied',
      })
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

  return {
    processBlocks,
    displayBlocks,
    stepCount,
    liveReasoning,
    liveContent,
    modelRound,
    modelRoundMax,
    lastSeq,
    activeTurnId,
    revision,
    reset,
    applyEvent,
    blocksFromMessage,
  }
}

import { onMounted, onUnmounted } from 'vue'
import type { BridgeEventChannel, BridgeEventMap } from '@shared/bridge/ipc'
import { bridgeClient } from '../client'

export function useBridgeEvent<C extends BridgeEventChannel>(
  channel: C,
  handler: (payload: BridgeEventMap[C]) => void,
) {
  let unsubscribe: (() => void) | undefined

  onMounted(() => {
    unsubscribe = bridgeClient.on(channel, handler)
  })

  onUnmounted(() => {
    unsubscribe?.()
  })
}

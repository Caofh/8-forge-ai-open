import type { RuntimeEvent } from '../../../shared/runtime/events'

type Listener = (event: RuntimeEvent) => void

const listeners = new Set<Listener>()

export const runtimeEventBus = {
  subscribe(listener: Listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },

  publish(event: RuntimeEvent) {
    for (const listener of listeners) {
      listener(event)
    }
  },
}

import type {
  BridgeEventChannel,
  BridgeEventMap,
  BridgeInvokeChannel,
  BridgeInvokeMap,
} from '@shared/bridge/ipc'

const IPC_UNAVAILABLE_KEY = 'common.errors.ipcUnavailable'

export function isIpcAvailable() {
  return Boolean(window.__ipc)
}

function getIpc() {
  if (!window.__ipc) {
    throw new Error(IPC_UNAVAILABLE_KEY)
  }
  return window.__ipc
}

export const bridgeClient = {
  invoke<C extends BridgeInvokeChannel>(
    channel: C,
    ...args: BridgeInvokeMap[C]['args']
  ): Promise<BridgeInvokeMap[C]['return']> {
    if (!isIpcAvailable()) {
      return Promise.reject(new Error(IPC_UNAVAILABLE_KEY))
    }
    return getIpc().invoke(channel, ...args) as Promise<BridgeInvokeMap[C]['return']>
  },

  on<C extends BridgeEventChannel>(
    channel: C,
    callback: (payload: BridgeEventMap[C]) => void,
  ) {
    if (!isIpcAvailable()) return () => {}
    return getIpc().on(channel, callback as (payload: unknown) => void)
  },
}

import { bridgeClient } from '../client'

export const demoApi = {
  ping(message: string) {
    return bridgeClient.invoke('bridge:ping', message)
  },
}

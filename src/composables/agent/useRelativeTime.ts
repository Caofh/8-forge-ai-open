import type { Composer } from 'vue-i18n'
import { useLocale } from '@/i18n/composables/useLocale'

export function useRelativeTime(t: Composer['t']) {
  const { formatDateTime } = useLocale()

  function formatRelativeTime(iso: string) {
    const diff = Date.now() - new Date(iso).getTime()
    const minutes = Math.floor(diff / 60000)
    if (minutes < 1) return t('agent.timeJustNow')
    if (minutes < 60) return t('agent.timeMinutes', { count: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('agent.timeHours', { count: hours })
    const days = Math.floor(hours / 24)
    if (days < 7) return t('agent.timeDays', { count: days })
    return formatDateTime(iso)
  }

  return { formatRelativeTime }
}

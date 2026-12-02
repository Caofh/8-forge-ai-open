import { useI18n } from 'vue-i18n'
import type { AppLocale } from '../index'
import { LOCALE_STORAGE_KEY, setHtmlLang } from '../index'

export function useLocale() {
  const { locale } = useI18n({ useScope: 'global' })

  function setLocale(lang: AppLocale) {
    locale.value = lang
    localStorage.setItem(LOCALE_STORAGE_KEY, lang)
    setHtmlLang(lang)
  }

  function formatDateTime(iso: string) {
    return new Date(iso).toLocaleString(locale.value)
  }

  return { locale, setLocale, formatDateTime }
}

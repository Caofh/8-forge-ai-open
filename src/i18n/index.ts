import { createI18n } from 'vue-i18n'
import zhCN from './locales/zh-CN'
import en from './locales/en'

export const LOCALE_STORAGE_KEY = 'app-locale'

export const SUPPORT_LOCALES = [
  { value: 'zh-CN', labelKey: 'common.locales.zh-CN' },
  { value: 'en', labelKey: 'common.locales.en' },
] as const

export type AppLocale = (typeof SUPPORT_LOCALES)[number]['value']

function getDefaultLocale(): AppLocale {
  const saved = localStorage.getItem(LOCALE_STORAGE_KEY)
  if (saved === 'zh-CN' || saved === 'en') return saved
  return 'zh-CN'
}

export const i18n = createI18n({
  legacy: false,
  locale: getDefaultLocale(),
  fallbackLocale: 'zh-CN',
  messages: {
    'zh-CN': zhCN,
    en,
  },
})

export function setHtmlLang(locale: AppLocale) {
  document.documentElement.lang = locale
}

export { useLocale } from './composables/useLocale'
export { translateError, translateRole, translateSessionTitle } from './utils/translate'

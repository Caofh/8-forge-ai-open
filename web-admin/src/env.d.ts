/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

interface ImportMetaEnv {
  readonly VITE_PUBLIC_PATH?: string
  readonly VITE_API_BASE?: string
  readonly VITE_SSO_LOGIN_URL?: string
  readonly VITE_SSO_SYSTEM_NAME?: string
  readonly VITE_ADMIN_MOCK?: string
  readonly VITE_ADMIN_MOCK_ROLE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

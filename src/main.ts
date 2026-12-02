import { createApp } from 'vue'
import './monaco-workers'
import App from './App.vue'
import './style.css'
import './assets/css/flex.css'
import { i18n, setHtmlLang } from './i18n'
import { initRootFontScale } from './utils/root-font-scale'

setHtmlLang(i18n.global.locale.value as 'zh-CN' | 'en')
initRootFontScale()

const app = createApp(App)

app.config.compilerOptions.isCustomElement = (tag) => tag === 'webview'

app
  .use(i18n)
  .mount('#app')

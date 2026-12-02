import { createApp } from 'vue'
import ElementPlus from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import * as ElementPlusIconsVue from '@element-plus/icons-vue'

import 'element-plus/dist/index.css'
import App from './App.vue'
import router from './router'
import './styles/index.css'

/**
 * 管理后台入口。
 *
 * 与 Electron 客户端（src/main.ts）完全独立：没有 i18n、没有 bridge、没有 preload，
 * 只依赖浏览器 API + axios + element-plus。
 *
 * 组件与样式都走全量引入：
 * 后台是内网/管理场景，首屏体积不是瓶颈，而全量引入能保证「模板里写到的组件一定存在」
 * （按需引入需要额外插件 + 每个组件手工登记，漏一个就是在运行时静默不渲染，排查成本更高）。
 * 真正需要减体积时，再换成 unplugin-vue-components + unplugin-auto-import。
 */
const app = createApp(App)

app.use(router)
app.use(ElementPlus, { locale: zhCn })

// 注册所有图标（element-plus 的图标是按组件注册的，模板里直接用 <el-icon><Plus /></el-icon>）
for (const [name, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(name, component)
}

app.mount('#app')

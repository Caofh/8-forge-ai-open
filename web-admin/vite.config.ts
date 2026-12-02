import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

/**
 * 管理后台是**独立的纯 Web 工程**：不参与 Electron 主进程 / preload 打包，
 * 也不会被 8-forge-ai 客户端的构建流程碰到（根目录 vite.config.ts 只处理 src / electron）。
 *
 * 部署时若挂在子路径（如 https://your-domain.example.com/admin/），把 VITE_PUBLIC_PATH 设成
 * 对应路径即可：它同时作为 vite base 和 vue-router 的 history base。
 *
 * ⚠️ base 只影响「产物里静态资源的引用前缀」：
 *    base = '/'            → <script src="/assets/index-xxx.js">   ← 挂在子路径下必然 404
 *    base = '/8ForgeAiAdmin/' → <script src="/8ForgeAiAdmin/assets/index-xxx.js">
 * 忘了设就会出现「index.html 能打开、但 js/css 全 404」的经典现象。
 * 为此 `build:admin`（scripts/deploy-admin.js --build）会在构建后校验产物，
 * base 与期望子路径不一致直接报错，避免又推上去一次。
 */

/** 把 base 规范成「以 / 开头、以 / 结尾」，避免 VITE_PUBLIC_PATH 少写斜杠时产物路径拼错 */
function normalizeBase(raw?: string): string {
  const value = (raw || '/').trim()
  if (!value || value === '/') return '/'
  // 允许填完整 URL（cdn 场景），这种情况原样返回，由 vite 自己处理
  if (/^https?:\/\//.test(value)) return value.endsWith('/') ? value : `${value}/`
  return `/${value.replace(/^\/+/, '').replace(/\/+$/, '')}/`
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const base = normalizeBase(env.VITE_PUBLIC_PATH)

  if (mode === 'production' && base === '/') {
    console.warn(
      '\n[8-forge-ai-admin] 警告：生产构建的 base 是 "/"，' +
        '如果后台部署在子路径（例如 /8ForgeAiAdmin/），静态资源会全部 404。\n' +
        '请在 .env.production 里设置 VITE_PUBLIC_PATH=/8ForgeAiAdmin/\n',
    )
  }

  return {
    base,
    plugins: [vue()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5300,
      strictPort: false,
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
    },
  }
})

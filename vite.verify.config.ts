/**
 * 仅供低代码 UI 验证脚本使用的临时 Vite 配置（不参与打包、不提交）。
 *
 * 为什么需要它：仓库的 vite.config.ts 里带了 `vite-plugin-electron`，插件会在
 * Electron 进程退出时执行 `process.exit(...)`（见 vite-plugin-electron/dist/base-*.mjs
 * 的 `process.electronApp.on('exit', process.exit)`）。在纯 headless 的环境里
 * Electron 起不来，于是 vite 会把 serve 一起带走 —— 后台起的 dev server 十几秒后
 * 就消失，端口上留下的是别处的服务，测试结果全是别人的。
 *
 * 这份配置只保留渲染层需要的东西（vue 插件 + 两个路径别名），
 * 与 vite.config.ts 的 renderer 部分一致。
 */
import path from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const root = path.resolve(__dirname)

export default defineConfig({
  root,
  server: {
    port: 5330,
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': path.resolve(root, 'src'),
      '@shared': path.resolve(root, 'shared'),
    },
  },
  plugins: [
    vue({
      template: {
        compilerOptions: {
          isCustomElement: (tag) => tag === 'webview',
        },
      },
    }),
  ],
  /**
   * 必须与 vite.config.ts 保持一致：`@napi-rs/canvas` 的 skia.*.node 是 Mach-O 二进制，
   * 依赖预构建读它就会报 `UNLOADABLE_DEPENDENCY: stream did not contain valid UTF-8`
   * 并直接退出 —— 少了这一行 dev server 根本起不来。
   */
  optimizeDeps: {
    exclude: ['@napi-rs/canvas'],
  },
})

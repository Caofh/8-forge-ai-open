/**
 * 截图链路共享的运行时配置（preload / index.html / dev server）。
 *
 * ── 为什么单独一个模块 ──────────────────────────────────────────────────
 * 只有 `electron/main/index.ts` 知道这三样路径，它注入一次、所有截图窗口共用
 * （结果面板见 window.ts，编辑器 / 固定到屏幕见 editor.ts）。
 *
 * 这些值原本放在 service.ts 里，而 service.ts 又要 import editor.ts（退出清理与
 * 临时目录前缀）。只要 editor.ts 反过来 import service.ts 拿配置，就形成
 * service ⇄ editor 的循环依赖。把配置提到这里，editor 只依赖这个叶子模块，
 * service 再 re-export 保持原有对外接口不变。
 */
export interface ScreenshotRuntimeOptions {
  preload: string
  indexHtml: string
  devServerUrl?: string
  /**
   * 界面语言（用于**主进程拼出来的临时页面**上的文案）。
   *
   * 固定到屏幕的小窗是拼出来的 HTML（不是 Vue 渲染的，见
   * editor.ts 文件头），它没法自己读 localStorage 里的 `app-locale`。这个值由渲染层
   * 在发起对应动作时**随手带上**（见 editor.ts 的 `resolveTempPageLocale`），这里只是
   * 兜底缺省值：与本应用默认语言一致。
   */
  locale?: 'zh-CN' | 'en'
}

let runtime: ScreenshotRuntimeOptions | null = null

export function configureScreenshotRuntime(options: ScreenshotRuntimeOptions): void {
  runtime = options
}

/** 取运行时配置；未注入（非 macOS / 初始化前）时为 null。 */
export function getScreenshotRuntime(): ScreenshotRuntimeOptions | null {
  return runtime
}

/**
 * 拼出某个渲染模式的窗口 URL。
 *
 * dev 下是 dev server 的 URL，打包后是 index.html 的 file:// URL；两种情况都要把
 * `forge_mode` 拼在正确的位置（已有 query 时用 `&`）。
 */
export function resolveScreenshotRendererUrl(devServerUrl: string | undefined, indexHtml: string, mode: string) {
  const base = devServerUrl || `file://${indexHtml}`
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}forge_mode=${mode}`
}

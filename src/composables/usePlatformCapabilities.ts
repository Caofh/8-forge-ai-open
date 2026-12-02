import { computed, readonly, ref } from 'vue'
import { bridge } from '@/bridge'
import type { AppPlatformCapabilities } from '@shared/bridge/ipc'

/**
 * 平台能力（渲染层唯一出处）。
 *
 * ------------------------------------------------------------------ 为什么需要它
 *
 * 本项目原本是 macOS 优先的：截图、滚动截屏、划词翻译、SourceTree 打开、
 * 应用内自更新、环境一键安装这些入口，在 Windows 上要么没有实现、要么实现方式完全不同。
 * 如果只在组件里写 `v-if="isMac"`，会有两个问题：
 *
 *  1. 平台上「有没有实现」和「是不是 mac」是两件事——将来给 Windows 补上截图，
 *     还得把所有 `isMac` 找出来改一遍；
 *  2. `navigator.platform` 在 Electron 里返回的是 `Win32` / `MacIntel`，
 *     与主进程 `process.platform`（`win32` / `darwin`）不是一套词，容易写错。
 *
 * 因此统一从主进程取一份能力快照（`bridge:get-platform-capabilities`），
 * 默认值按「全部不支持」渲染，拿到真实值后再补上——这样即使 IPC 失败，
 * 也不会在 Windows 上闪出一个点了没反应的按钮。
 *
 * 使用方式：
 * ```ts
 * const caps = usePlatformCapabilities()
 * caps.canScreenshot          // ref<boolean>，用于 v-if
 * ```
 */

/** 保守默认值：能力未知时一律当作「不支持」，避免露出无效入口。 */
const DEFAULT_CAPABILITIES: AppPlatformCapabilities = {
  platform: 'unknown',
  isMac: false,
  isWindows: false,
  screenshot: false,
  selectionTranslate: false,
  externalTerminal: false,
  sourceTreeCli: false,
  localAppScan: false,
  localEnvScan: false,
  autoUpdate: false,
  envAutoInstall: false,
  notificationSettingsDeeplink: false,
  externalTerminalLabel: 'Terminal',
}

/** 全局单例：能力在一次会话内不变，没必要每个组件各请求一次。 */
const capabilities = ref<AppPlatformCapabilities>({ ...DEFAULT_CAPABILITIES })
let loaded = false
let loading: Promise<void> | null = null

/**
 * 加载平台能力（幂等）。
 *
 * 在 `App.vue` 的挂载阶段调用一次即可；组件里调 `usePlatformCapabilities()`
 * 会顺带触发一次加载，因此也不怕漏调。
 */
export function loadPlatformCapabilities(): Promise<void> {
  if (loaded) return Promise.resolve()
  if (loading) return loading

  loading = (async () => {
    try {
      const result = await bridge.app.getPlatformCapabilities()
      if (result) capabilities.value = result
    } catch (error) {
      // 取不到能力时保持「全部不支持」：宁可少显示入口，也不要露出死按钮。
      console.warn('[platform] failed to load capabilities:', error)
    } finally {
      loaded = true
      loading = null
    }
  })()

  return loading
}

export function usePlatformCapabilities() {
  // 组件里可能早于 App.vue 挂载就用到它，这里兜一次（内部已幂等）。
  void loadPlatformCapabilities()

  return {
    /** 原始能力快照（只读） */
    capabilities: readonly(capabilities),
    /** 截图 / 滚动截屏 */
    canScreenshot: computed(() => capabilities.value.screenshot),
    /** 划词翻译 */
    canSelectionTranslate: computed(() => capabilities.value.selectionTranslate),
    /** 在外部终端执行命令 */
    canOpenExternalTerminal: computed(() => capabilities.value.externalTerminal),
    /** SourceTree 命令行（stree） */
    canUseSourceTreeCli: computed(() => capabilities.value.sourceTreeCli),
    /** 本机已安装软件扫描 */
    canScanLocalApps: computed(() => capabilities.value.localAppScan),
    /** 本机开发环境扫描 */
    canScanLocalEnv: computed(() => capabilities.value.localEnvScan),
    /** 应用内自更新 */
    canAutoUpdate: computed(() => capabilities.value.autoUpdate),
    /** 环境依赖一键安装 */
    canAutoInstallEnv: computed(() => capabilities.value.envAutoInstall),
    /** 「打开系统通知设置」深链 */
    canOpenNotificationSettings: computed(() => capabilities.value.notificationSettingsDeeplink),
    isMac: computed(() => capabilities.value.isMac),
    isWindows: computed(() => capabilities.value.isWindows),
    /**
     * 判断某个能力是否可用。
     *
     * 用函数而不是一堆独立 ref，是为了让模板里可以写成
     * `v-if="caps.supports('screenshot')"`，新增能力时不用再改 composable。
     */
    supports(key: keyof AppPlatformCapabilities): boolean {
      const value = capabilities.value[key]
      return typeof value === 'boolean' ? value : false
    },
    /** 外部终端展示名（Terminal / Windows Terminal） */
    externalTerminalLabel: computed(() => capabilities.value.externalTerminalLabel),
  }
}

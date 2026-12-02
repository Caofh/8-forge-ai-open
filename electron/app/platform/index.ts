/**
 * 平台能力开关（唯一出处）。
 *
 * ------------------------------------------------------------------ 为什么单独开这个文件
 *
 * 项目原本是 macOS 优先实现的：`process.platform === 'darwin'` 的判断散落在 19 个文件里，
 * 直接在里面加 `=== 'win32'` 分支会让「哪些能力 Windows 根本没有」这件事变得不可查。
 *
 * 这里只回答一个问题：**当前平台支持哪些系统能力**。业务侧仍然走各自的实现，
 * 但「这个平台支不支持」一律从这里问，不再各处硬编码 `process.platform`。
 * 好处是加平台时只需要改这一个文件，而且渲染层可以拿到同一份判断（见
 * `bridge:get-platform-capabilities`），不会出现「菜单展示了但点了没反应」。
 *
 * 设计约束（刻意为之）：
 *  - 不 import electron、不做副作用 —— 渲染层与 worker 都能安全引用；
 *    （唯一的例外是 Windows 上 `externalTerminalLabel` 会做一次只读的文件探测，
 *    用来判断实际会拉起 Git Bash 还是 Windows Terminal，见 `windows-git-bash.ts`；
 *      渲染层不引用本文件，它通过 IPC 拿快照。）
 *  - macOS 的全部取值保持原样（原本就是 darwin 才有的能力，这里仍然是 darwin 才返回 true），
 *    因此引入本文件不会改变 mac 上任何既有行为。
 */

import { detectGitBashSync } from './windows-git-bash'

export const IS_MAC = process.platform === 'darwin'
export const IS_WINDOWS = process.platform === 'win32'
export const IS_LINUX = process.platform === 'linux'

/**
 * 截图 / 滚动截屏 / 划词翻译：整块依赖 macOS 专有途径
 * （`screencapture`、`CGEventTap`、`osascript`、`app.setActivationPolicy`）。
 *
 * Windows 上没有等价的一键实现（要 `desktopCapturer` + Win32 全局热键 + 自绘框选层），
 * 属于「重写一份」而不是「加个分支」，因此本版本直接判定为不支持：
 * 主进程链路早退、渲染层按钮隐藏（见 `supportsScreenshot`）。
 */
export const SUPPORTS_SCREENSHOT = IS_MAC

/** 划词翻译同样依赖 macOS 辅助功能（AX）API，与截图同源。 */
export const SUPPORTS_SELECTION_TRANSLATE = IS_MAC

/**
 * 「在外部终端里执行命令」。
 *
 * macOS：Terminal.app（AppleScript + `.command` 回退）；
 * Windows：Git Bash（`mintty` + `bash`，装了 Git for Windows 时）优先，
 * 回退 Windows Terminal（`wt.exe`），再回退 `powershell -NoExit`。
 * 两条实现都在，因此两边都返回 true。
 */
export const SUPPORTS_EXTERNAL_TERMINAL = IS_MAC || IS_WINDOWS

/**
 * SourceTree 命令行工具（`stree`）。
 *
 * 该 CLI 只有 macOS 版安装项，Windows 版 SourceTree 不提供 `stree` 命令，
 * 因此 Windows 上「用 SourceTree 打开」整块隐藏。
 */
export const SUPPORTS_SOURCETREE_CLI = IS_MAC

/**
 * 本机已安装软件扫描。
 *
 * macOS 扫 `/Applications` + `plutil`/`sips`；Windows 扫注册表 Uninstall 键 +
 * `%ProgramFiles%` 等目录（实现见 `local-environment-windows.ts`）。两边都支持。
 */
export const SUPPORTS_LOCAL_APP_SCAN = IS_MAC || IS_WINDOWS

/** 本机开发环境扫描（brew / nvm / nrm / pyenv）：目前只有 macOS 的 zsh 实现。 */
export const SUPPORTS_LOCAL_ENV_SCAN = IS_MAC

/**
 * 应用内自更新。
 *
 * 发布链路（`update-info-latest.json` + `curl | bash` 安装脚本）只产出 dmg，
 * Windows 的 NSIS 包还没有对应的更新描述与静默安装脚本，因此先隐藏入口，
 * 避免用户点了拿到一个必然失败的 bash 命令。
 */
export const SUPPORTS_AUTO_UPDATE = IS_MAC

/**
 * 「一键安装开发环境依赖」（Node.js / NVM / Python3）走的仍是 macOS 安装脚本
 * （Homebrew + zsh），Windows 上不提供该按钮。
 */
export const SUPPORTS_ENV_AUTO_INSTALL = IS_MAC

/** 系统通知权限的「打开系统设置」深链：macOS 是 x-apple.systempreferences，Windows 是 ms-settings。 */
export const SUPPORTS_NOTIFICATION_SETTINGS_DEEPLINK = IS_MAC || IS_WINDOWS

/**
 * 渲染层可见的能力快照。
 *
 * 与上面的常量一一对应，单独导出是为了让 IPC 层有一个稳定的 JSON 形态，
 * 渲染层不必自己再判断 `navigator.platform`（后者在 Windows 上也可能被伪装）。
 */
export interface PlatformCapabilities {
  platform: NodeJS.Platform
  isMac: boolean
  isWindows: boolean
  screenshot: boolean
  selectionTranslate: boolean
  externalTerminal: boolean
  sourceTreeCli: boolean
  localAppScan: boolean
  localEnvScan: boolean
  autoUpdate: boolean
  envAutoInstall: boolean
  notificationSettingsDeeplink: boolean
  /** 当前平台「用终端打开」的展示名，供按钮文案使用。 */
  externalTerminalLabel: string
}

export function getPlatformCapabilities(): PlatformCapabilities {
  return {
    platform: process.platform,
    isMac: IS_MAC,
    isWindows: IS_WINDOWS,
    screenshot: SUPPORTS_SCREENSHOT,
    selectionTranslate: SUPPORTS_SELECTION_TRANSLATE,
    externalTerminal: SUPPORTS_EXTERNAL_TERMINAL,
    sourceTreeCli: SUPPORTS_SOURCETREE_CLI,
    localAppScan: SUPPORTS_LOCAL_APP_SCAN,
    localEnvScan: SUPPORTS_LOCAL_ENV_SCAN,
    autoUpdate: SUPPORTS_AUTO_UPDATE,
    envAutoInstall: SUPPORTS_ENV_AUTO_INSTALL,
    notificationSettingsDeeplink: SUPPORTS_NOTIFICATION_SETTINGS_DEEPLINK,
    // Windows 上装没装 Git 决定实际拉起的是哪个终端，按钮文案也跟着走（mac 恒为 Terminal）。
    externalTerminalLabel: IS_MAC
      ? 'Terminal'
      : IS_WINDOWS
        ? (detectGitBashSync() ? 'Git Bash' : 'Windows Terminal')
        : 'Terminal',
  }
}
